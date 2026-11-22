import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import {
  api, ApiError, assignableReps, attributionTargets, currentUser, isAdminUser, ownerFilterFor, repLabel,
  scopeSuffix, SHARED_QUEUE_FILTER_VALUE, SHARED_QUEUE_LABEL,
  PLAFOND_AFFECTATION,
  type AttributionFilters, type BulkAssignFilterPreview, type BulkAssignPreview,
  type ContactMetrics, type ContactSavedView, type FiltreSite, type ManagerContactView, type TeamUser,
} from '../lib/api';
import { isManager } from '../lib/permissions';
import { PAGE_TABS, readTab, withTab, type TabOf } from '../lib/tabParams';
import { ScreenTabs } from '../components/ui/screen-tabs';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { Segmented } from '../components/ui/segmented';
import { PageHeader } from '../components/ui/page-header';
import { Card, CardContent } from '../components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { computeWidths } from '../lib/tableWidths';
import { Dialog, DialogHeader, DialogTitle, DialogFooter } from '../components/ui/dialog';
import { Badge } from '../components/ui/badge';
import { ErrorState } from '../components/ui/error-state';
import { Skeleton } from '../components/ui/skeleton';
import { ContactEditDialog } from '../components/contacts/ContactEditDialog';
import { CreateLotDialog } from '../components/contacts/CreateLotDialog';
import { PortfolioEmptyNotice } from '../components/contacts/portfolio-empty-notice';
import { ProspectDrawer, ProspectNameButton, type ProspectDrawerTab } from '../components/contacts/ProspectDrawer';
import { ContactCard } from '../components/contacts/ContactCard';
import {
  ContactsFiltersDrawer,
  FiltersField,
  FiltersPresetButton,
  FiltersSection,
} from '../components/contacts/ContactsFiltersDrawer';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { FOCUS_RING } from '../components/ui/focus';
import {
  Plus, Search, Edit, Eye, EyeOff, ChevronUp, ChevronDown, Download, Archive, ArrowUpDown, X,
  Globe, RotateCcw, Flame, Gem, RefreshCw, Ban, MapPinOff, Star,
  MapPin, Users, Check, CheckCircle2, ChevronLeft, ChevronRight, AlertTriangle, Loader2,
  ShieldAlert, ShieldCheck, Hash, Undo2, SlidersHorizontal,
  Bookmark, Save, Trash2, Upload, Phone,
} from 'lucide-react';
import { useToast } from '../components/ui/toast';
import { STAGES, LANGUAGES, formatDate, cn } from '../lib/utils';
import { OPEN_CONTACT_STAGES, contactStageErrorMessage } from '../lib/contactMachine';
import { ÉTAPE, NE_PAS_APPELER, callResultLabel } from '../lib/vocabulary';
import { StageBadge, DncBadge } from '../components/ui/status-badges';
import type { Contact } from '../types';

const PRESETS: { id: string; label: string; icon: React.ElementType; hint: string; filters: Partial<Record<string, string>> }[] = [
  { id: 'chaud', label: 'Chaud', icon: Flame, hint: 'Sans site + joignable', filters: { hasSite: 'pas_de_site', reach: 'true' } },
  { id: 'premium', label: 'Premium', icon: Gem, hint: 'Sans site · note 4,5+', filters: { hasSite: 'pas_de_site', reach: 'true', minRating: '4.5' } },
  { id: 'refonte', label: 'Refonte', icon: RefreshCw, hint: 'Avec site · joignable', filters: { hasSite: 'site_fonctionnel', reach: 'true' } },
  { id: 'injoignables', label: 'Injoignables', icon: Ban, hint: 'Sans téléphone', filters: { reach: 'false' } },
  { id: 'sans_ville', label: 'Sans ville', icon: MapPinOff, hint: 'Adresse manquante à géolocaliser', filters: { city: '__empty__' } },
  { id: 'avec_avis', label: 'Avec avis', icon: Star, hint: '10 avis Google ou plus', filters: { hasReviews: 'true', minReviews: '10' } },
];

// Largeurs du tableau des prospects.
//
// Le tableau doit toujours tenir dans la carte, sans scroll horizontal. Les
// colonnes fluides se partagent l'espace restant selon un ratio ; « Prospect »
// et « Actions » ont une largeur fixe. Les ratios sont persistés, pas les
// pixels : redimensionner la fenêtre ne casse donc jamais la mise en page.
const FLUID_COLUMNS = ['phone', 'city', 'stage', 'assignedTo', 'suivi'] as const;
type FluidColumn = (typeof FLUID_COLUMNS)[number];

// Budget par défaut, calibré sur le contenu réel : un numéro suisse complet
// tient dans « Téléphone », un badge d'étape dans « Étape », et « Suivi »
// garde assez de place pour deux lignes sans écraser ses voisines.
const DEFAULT_RATIOS: Record<FluidColumn, number> = {
  phone: 160,
  city: 125,
  stage: 130,
  assignedTo: 110,
  suivi: 230,
};

const MIN_COL_WIDTHS: Record<FluidColumn, number> = {
  phone: 72,
  city: 64,
  stage: 80,
  assignedTo: 80,
  suivi: 110,
};

const RATIOS_STORAGE_KEY = 'crm_col_ratios_v2';
const ACTIONS_WIDTH = 64;

function prospectWidthFor(containerWidth: number) {
  if (containerWidth >= 1000) return 260;
  if (containerWidth >= 800) return 220;
  return 200;
}

function useColumnRatios() {
  const [ratios, setRatios] = useState<Record<FluidColumn, number>>(() => {
    try {
      const saved = localStorage.getItem(RATIOS_STORAGE_KEY);
      if (!saved) return { ...DEFAULT_RATIOS };
      const parsed = JSON.parse(saved) as Partial<Record<FluidColumn, number>>;
      const merged = { ...DEFAULT_RATIOS };
      for (const key of FLUID_COLUMNS) {
        const value = Number(parsed[key]);
        if (Number.isFinite(value) && value > 0) merged[key] = value;
      }
      return merged;
    } catch { return { ...DEFAULT_RATIOS }; }
  });
  const persist = (next: Record<FluidColumn, number>) => {
    try { localStorage.setItem(RATIOS_STORAGE_KEY, JSON.stringify(next)); } catch { /* quota/privé */ }
  };
  return { ratios, setRatios, persist };
}

/**
 * POIGNÉE DE REDIMENSIONNEMENT D'UNE COLONNE.
 *
 * Modèle « frontière » : la colonne gagne (ou perd) la largeur déplacée, et sa
 * voisine de droite absorbe l'inverse. Le total reste constant, donc le
 * tableau ne déborde jamais et les autres colonnes ne bougent pas.
 *
 * Pointer capture : le glissement continue hors de l'en-tête et le relâchement
 * est toujours reçu. L'aperçu passe par requestAnimationFrame ; la persistance
 * n'a lieu qu'au relâchement.
 */
function ColumnResizeHandle({
  field,
  label,
  onPreview,
  onCommit,
  onReset,
}: {
  field: string;
  label: string;
  onPreview: (field: string, width: number, startWidth: number, nextStartWidth: number) => void;
  onCommit: (field: string, width: number, startWidth: number, nextStartWidth: number) => void;
  onReset: () => void;
}) {
  const drag = useRef<{
    startX: number;
    startWidth: number;
    nextStartWidth: number;
    pending: number | null;
    raf: number | null;
  } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const th = event.currentTarget.closest('th');
    const nextTh = th?.nextElementSibling as HTMLElement | null;
    if (!th || !nextTh) return;
    // Largeurs RÉELLEMENT rendues : le navigateur peut arrondir, et partir
    // d'une valeur stockée produisait un saut au premier pixel.
    drag.current = {
      startX: event.clientX,
      startWidth: th.getBoundingClientRect().width,
      nextStartWidth: nextTh.getBoundingClientRect().width,
      pending: null,
      raf: null,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    state.pending = Math.max(60, Math.round(state.startWidth + event.clientX - state.startX));
    if (state.raf !== null) return;
    state.raf = requestAnimationFrame(() => {
      if (!state || state.pending === null) return;
      state.raf = null;
      onPreview(field, state.pending, state.startWidth, state.nextStartWidth);
    });
  };

  const finish = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    if (state.raf !== null) cancelAnimationFrame(state.raf);
    const width = state.pending ?? state.startWidth;
    onCommit(field, width, state.startWidth, state.nextStartWidth);
    drag.current = null;
    setDragging(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* déjà relâché */ }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={`Redimensionner la colonne ${label}`}
      title="Glisser pour redimensionner · double-clic pour réinitialiser"
      data-testid={`col-resize-${field}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={finish}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onReset();
      }}
      onClick={(event) => event.stopPropagation()}
      className="absolute right-0 top-0 z-10 h-full w-2 cursor-col-resize touch-none select-none"
    >
      <span
        aria-hidden="true"
        className={`absolute right-0 top-1/2 h-6 w-px -translate-y-1/2 transition-colors ${
          dragging ? 'bg-primary' : 'bg-muted-foreground/50 group-hover:bg-primary'
        }`}
      />
    </div>
  );
}

/**
 * Trait statique pour les colonnes non redimensionnables (Prospect, Suivi).
 * Sans lui, l'en-tête paraît « collé » à sa voisine alors que toutes les autres
 * colonnes ont un séparateur.
 */
function HeaderSeparator() {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute right-0 top-1/2 h-6 w-px -translate-y-1/2 bg-muted-foreground/50"
    />
  );
}

function ResizableTh({
  label, field, widths, onResize, onResizeEnd, onReset, sortField, sortDir, onSort,
}: {
  label: string; field: string; widths: Record<string, number>;
  onResize: (field: string, w: number, startW: number, nextStartW: number) => void;
  onResizeEnd: (field: string, w: number, startW: number, nextStartW: number) => void;
  onReset: () => void;
  sortField: string; sortDir: 'asc' | 'desc';
  onSort: (field: string) => void;
}) {
  const isActive = sortField === field;

  return (
    <TableHead
      sortDirection={isActive ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className="group relative px-3 text-left align-middle font-medium text-muted-foreground select-none"
      style={{ width: widths[field] }}
    >
      <div className="flex cursor-pointer items-center gap-1" onClick={() => onSort(field)}>
        <span className="truncate">{label}</span>
        {isActive ? (
          sortDir === 'asc' ? <ChevronUp className="h-3 w-3 flex-shrink-0" /> : <ChevronDown className="h-3 w-3 flex-shrink-0" />
        ) : (
          <ArrowUpDown className="h-3 w-3 flex-shrink-0 opacity-30" />
        )}
      </div>
      <ColumnResizeHandle
        field={field}
        label={label}
        onPreview={onResize}
        onCommit={onResizeEnd}
        onReset={onReset}
      />
    </TableHead>
  );
}

export function RowActionsMenu({
  contact,
  isHidden,
  isAdmin,
  onCall,
  onView,
  onEdit,
  onHide,
  onArchive,
  onRestore,
  initialOpen = false,
}: {
  contact: Contact;
  isHidden: boolean;
  isAdmin: boolean;
  /** Ouvre le menu au premier rendu (tests de rendu ; jamais utilisé en prod). */
  initialOpen?: boolean;
  /** Ouvre le poste d'appel sur CE prospect (`/phoning?contact=<id>`). */
  onCall: () => void;
  onView: () => void;
  onEdit: () => void;
  onHide: () => void;
  onArchive: () => void;
  onRestore: () => void;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLSpanElement>(null);

  /**
   * Le menu est monté DANS `document.body` (portal) : le conteneur de tableau
   * porte `overflow-x-auto`, qui coupe tout enfant `absolute` et transforme le
   * déroulé en zone de scroll interne. On calcule donc une position `fixed`
   * à partir du bouton, avec bascule au-dessus quand le bas de l'écran manque.
   */
  const place = useCallback(() => {
    if (typeof window === 'undefined') return;
    const el = buttonRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = 240; // w-60
    const height = (isAdmin ? 5 : 4) * 44 + 10;
    const openAbove = rect.bottom + height + 8 > window.innerHeight && rect.top - height - 8 > 0;
    setPosition({
      top: Math.max(8, openAbove ? rect.top - height - 6 : rect.bottom + 6),
      left: Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8),
    });
  }, [isAdmin]);

  useEffect(() => {
    if (!open) return;
    place();
    const onClickWhileOpen = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!ref.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    };
    const onKeyWhileOpen = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    // Un menu `fixed` ne suit pas le scroll : on le ferme plutôt que de le
    // laisser flotter au-dessus d'une autre ligne après un défilement.
    const onViewportChange = () => setOpen(false);
    document.addEventListener('mousedown', onClickWhileOpen);
    document.addEventListener('keydown', onKeyWhileOpen);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    return () => {
      document.removeEventListener('mousedown', onClickWhileOpen);
      document.removeEventListener('keydown', onKeyWhileOpen);
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('resize', onViewportChange);
    };
  }, [open, place]);

  const item = (
    label: string,
    icon: React.ReactNode,
    action: () => void,
    className = '',
    testId?: string,
    tour?: string,
  ) => (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      data-tour={tour}
      className={`flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/50 ${className}`}
      onClick={() => { setOpen(false); action(); }}
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );

  const menu = (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Actions du prospect"
      data-testid="contact-row-menu"
      className="w-60 max-w-[calc(100vw-16px)] rounded-md border border-border bg-card py-1 shadow-card-hover"
    >
      {/* Appeler reste la PREMIÈRE action : c'est le geste métier de cet
          écran, avant toute consultation de fiche. */}
      {item('Appeler', <Phone className="h-4 w-4 text-primary" />, onCall, '', 'contact-row-call')}
      {item('Ouvrir le panneau prospect', <Eye className="h-4 w-4" />, () => { onView(); window.dispatchEvent(new CustomEvent('onboarding:event', { detail: { key: 'prospect-drawer-open' } })); }, '', undefined, 'contact-open-drawer')}
      {item('Modifier le prospect', <Edit className="h-4 w-4" />, onEdit)}
      {item(
        isHidden ? 'Rétablir le prospect' : 'Masquer le prospect',
        isHidden ? <Eye className="h-4 w-4 text-success" /> : <EyeOff className="h-4 w-4" />,
        onHide,
      )}
      {isAdmin && (
        contact.archivedAt
          ? item('Restaurer le prospect', <RotateCcw className="h-4 w-4 text-success" />, onRestore)
          : item('Archiver le prospect', <Archive className="h-4 w-4 text-muted-foreground" />, onArchive)
      )}
    </div>
  );

  return (
    <div className="relative inline-block" ref={ref}>
      {/* Button ne forwarde pas de ref : le repère de position est le wrapper,
          qui a exactement la taille du bouton. */}
      <span ref={buttonRef} className="inline-flex">
        <Button
          variant="ghost"
          size="icon"
          className="min-h-11 min-w-11"
          aria-label="Actions du prospect"
          data-tour="contact-row-menu"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => {
            if (!open) place();
            setOpen(o => !o);
          }}
        >
          <ChevronDown className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} />
        </Button>
      </span>
      {open && (
        typeof document !== 'undefined' && position
          ? createPortal(
              <div style={{ position: 'fixed', top: position.top, left: position.left, zIndex: 60 }}>
                {menu}
              </div>,
              document.body,
            )
          : <div className="absolute right-0 top-11 z-20">{menu}</div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Menu secondaire d'attribution
 * ------------------------------------------------------------------ */

export interface SecondaryActionItem {
  id: string;
  label: string;
  description?: string;
  icon?: React.ReactNode;
  onSelect: () => void;
}

/**
 * Menu déroulant discret pour les actions de lot secondaires.
 *
 * « Affecter par ville » ne vit plus sur la barre principale : l'entrée
 * d'attribution visible reste la sélection, et ce menu propose les deux
 * parcours de gros lot (par ville, ou la page Attribution par filtres).
 * Le menu reprend le comportement clavier/pointer du menu d'actions de ligne.
 */
export function SecondaryActionsMenu({
  label,
  items,
  triggerLabel,
  triggerIcon,
}: {
  label: string;
  items: SecondaryActionItem[];
  triggerLabel: string;
  triggerIcon?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClickWhileOpen = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyWhileOpen = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onClickWhileOpen);
    document.addEventListener('keydown', onKeyWhileOpen);
    return () => {
      document.removeEventListener('mousedown', onClickWhileOpen);
      document.removeEventListener('keydown', onKeyWhileOpen);
    };
  }, [open]);

  return (
    <div className="relative inline-block" ref={ref}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {triggerIcon}
        {triggerLabel}
        <ChevronDown
          className={cn('ml-1 h-3.5 w-3.5 transition-transform', open && 'rotate-180')}
          aria-hidden="true"
        />
      </Button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="absolute right-0 top-12 z-30 w-64 rounded-md border border-border bg-card py-1 text-card-foreground shadow-card-hover"
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className={cn(
                'flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted/50',
                FOCUS_RING,
              )}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.icon}
              <span className="min-w-0 flex-1">
                <span className="block">{item.label}</span>
                {item.description && (
                  <span className="block text-xs font-normal text-muted-foreground">
                    {item.description}
                  </span>
                )}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * États de chargement / liste
 * ------------------------------------------------------------------ */

/** Squelette de liste : garde la page et sa hiérarchie pendant le chargement. */
export function ProspectsListSkeleton() {
  return (
    <div aria-busy="true" aria-label="Chargement des prospects" className="space-y-3">
      <div className="space-y-2 md:hidden">
        {Array.from({ length: 4 }).map((_, index) => (
          <Skeleton key={index} variant="card" className="h-36 w-full" />
        ))}
      </div>
      <Card className="hidden md:block">
        <CardContent className="space-y-2 p-3">
          {Array.from({ length: 8 }).map((_, index) => (
            <Skeleton key={index} variant="row" className="w-full" />
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Affectation en masse par ville
 * ------------------------------------------------------------------ */

/** La liste fait ~1 449 entrées : jamais rendue d'un bloc, toujours paginée. */
const CITY_PAGE_SIZE = 40;
/** Nombre maximum de villes détaillées dans l'aperçu avant le « … et N autres ». */
const PREVIEW_CITY_ROWS = 10;

/** « geneve » doit trouver « Genève » : on compare sans accents ni casse. */
const COMBINING_MARKS = /[̀-ͯ]/g;

function foldForSearch(value: string): string {
  return value.normalize('NFD').replace(COMBINING_MARKS, '').toLowerCase();
}

interface CityPickerPanelProps {
  /** Liste déjà chargée par la page (GET /contacts/cities) — aucun 2e appel. */
  cities: string[];
  /** Effectifs connus, issus d'un aperçu précédent. */
  counts: Record<string, number>;
  selected: string[];
  onChange: (next: string[]) => void;
}

/**
 * Corps du sélecteur de villes : recherche, multi-sélection, pagination.
 *
 * Une liste déroulante de 1 449 entrées était le défaut exact relevé en revue
 * visuelle. Ici la liste est PAGINÉE (40 par page, indicateur de résultats
 * explicite) et n'a aucune zone de hauteur fixe : pas de ligne coupée en plein
 * milieu, puisqu'il n'y a pas de débordement à masquer.
 *
 * Ce panneau vit DANS la boîte principale (étape 1), pas dans une boîte
 * empilée : deux modales superposées se disputent la touche Échap et le focus,
 * et l'utilisateur ne sait plus laquelle est au-dessus.
 */
function CityPickerPanel({ cities, counts, selected, onChange }: CityPickerPanelProps) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [onlySelected, setOnlySelected] = useState(false);

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  // Une ville devenue vide reste cochée dans l'état mais plus rien à affecter :
  // elle sort des compteurs pour ne pas contredire l'avertissement de l'étape 2.
  const effectiveSelected = useMemo(() => selected.filter(c => counts[c] !== 0), [selected, counts]);
  const effectiveSet = useMemo(() => new Set(effectiveSelected), [effectiveSelected]);

  const filtered = useMemo(() => {
    const needle = foldForSearch(query.trim());
    const base = onlySelected ? cities.filter(c => effectiveSet.has(c)) : cities;
    if (!needle) return base;
    return base.filter(c => foldForSearch(c).includes(needle));
  }, [cities, query, onlySelected, effectiveSet]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / CITY_PAGE_SIZE));
  // Un filtre réduit la liste : on revient en page 1 plutôt que d'afficher « page 4 sur 1 ».
  const safePage = Math.min(page, pageCount);
  const rows = filtered.slice((safePage - 1) * CITY_PAGE_SIZE, safePage * CITY_PAGE_SIZE);
  const from = filtered.length === 0 ? 0 : (safePage - 1) * CITY_PAGE_SIZE + 1;
  const to = Math.min(safePage * CITY_PAGE_SIZE, filtered.length);

  const toggle = (city: string) => {
    // Une ville sans prospect ne peut pas être affectée : on refuse, et le
    // navigateur ne voit pas de case cochable dessus.
    if (counts[city] === 0) return;
    onChange(selectedSet.has(city) ? selected.filter(c => c !== city) : [...selected, city]);
  };

  const selectableRows = rows.filter(c => counts[c] !== 0);
  const allRowsSelected = selectableRows.length > 0 && selectableRows.every(c => selectedSet.has(c));

  return (
    <>
      <p className="mt-1 text-sm text-muted-foreground">
        Choisissez les villes dont tous les prospects seront pris d&apos;un coup.
        {effectiveSelected.length > 0 && (
          <> <span className="font-medium text-foreground tabular-nums">{effectiveSelected.length}</span> ville{effectiveSelected.length > 1 ? 's' : ''} sélectionnée{effectiveSelected.length > 1 ? 's' : ''}.</>
        )}
      </p>

      <div className="relative mt-3">
        <Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <Input
          className="pl-9"
          value={query}
          autoFocus
          onChange={(e) => { setQuery(e.target.value); setPage(1); }}
          placeholder="Rechercher une ville…"
          aria-label="Rechercher une ville"
        />
        {query && (
          <button
            type="button"
            onClick={() => { setQuery(''); setPage(1); }}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
            aria-label="Effacer la recherche"
          >
            Effacer
          </button>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Portée de la liste" className="flex rounded-md border p-0.5">
          <button
            type="button"
            onClick={() => { setOnlySelected(false); setPage(1); }}
            aria-pressed={!onlySelected}
            className={cn(
              'rounded px-2.5 py-1 text-xs font-medium transition-colors',
              !onlySelected ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted',
            )}
          >
            Toutes les villes
          </button>
          <button
            type="button"
            onClick={() => { setOnlySelected(true); setPage(1); }}
            aria-pressed={onlySelected}
            className={cn(
              'rounded px-2.5 py-1 text-xs font-medium transition-colors',
              onlySelected ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted',
            )}
          >
            Ma sélection ({effectiveSelected.length})
          </button>
        </div>
        <div className="flex-1" />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={selectableRows.length === 0}
          onClick={() => {
            if (allRowsSelected) {
              onChange(selected.filter(c => !selectableRows.includes(c)));
            } else {
              const next = new Set(selected);
              selectableRows.forEach(c => next.add(c));
              onChange(cities.filter(c => next.has(c)));
            }
          }}
        >
          {allRowsSelected ? 'Retirer cette page' : `Tout cocher cette page (${selectableRows.length})`}
        </Button>
        {effectiveSelected.length > 0 && (
          <Button type="button" size="sm" variant="ghost" onClick={() => onChange([])}>
            Tout désélectionner
          </Button>
        )}
      </div>

      {/* Liste paginée : pas de conteneur à hauteur fixe, donc aucune ligne coupée. */}
      <div className="mt-3 rounded-md border">
        {rows.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">
            {cities.length === 0
              ? 'Chargement des villes…'
              : onlySelected
                ? 'Aucune ville sélectionnée pour l’instant.'
                : `Aucune ville ne correspond à « ${query.trim()} ».`}
          </p>
        ) : (
          <ul className="divide-y">
            {rows.map(city => {
              const known = counts[city];
              const empty = known === 0;
              const isOn = selectedSet.has(city);
              return (
                <li key={city}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isOn}
                    disabled={empty}
                    onClick={() => toggle(city)}
                    title={empty ? 'Aucun prospect dans cette ville : rien à affecter.' : undefined}
                    className={cn(
                      'flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm transition-colors',
                      empty ? 'cursor-not-allowed text-muted-foreground/60' : 'hover:bg-muted/50',
                      isOn && !empty && 'bg-muted/40',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border',
                        isOn && !empty ? 'border-primary bg-primary text-primary-foreground' : 'border-input',
                        empty && 'opacity-40',
                      )}
                    >
                      {isOn && !empty && <Check className="h-3 w-3" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{city}</span>
                    {known != null ? (
                      <span className={cn('flex-shrink-0 text-xs tabular-nums', empty ? 'text-muted-foreground/70' : 'text-muted-foreground')}>
                        {empty ? 'aucun prospect' : `${known.toLocaleString('fr-CH')} prospect${known > 1 ? 's' : ''}`}
                      </span>
                    ) : (
                      <span className="flex-shrink-0 text-xs text-muted-foreground/50" title="Effectif inconnu : l'aperçu le calculera">
                        effectif inconnu
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Indicateur de résultats : impossible de croire que la liste s'arrête là. */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {filtered.length === 0
            ? 'Aucun résultat'
            : `${from}–${to} sur ${filtered.length.toLocaleString('fr-CH')} ville${filtered.length > 1 ? 's' : ''}`}
          {Object.keys(counts).length > 0 && ' · effectifs issus du dernier aperçu'}
        </span>
        <div className="flex items-center gap-1">
          <Button
            type="button" size="sm" variant="outline"
            disabled={safePage <= 1}
            onClick={() => setPage(safePage - 1)}
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" /> Précédent
          </Button>
          <span className="px-1 tabular-nums">Page {safePage} / {pageCount}</span>
          <Button
            type="button" size="sm" variant="outline"
            disabled={safePage >= pageCount}
            onClick={() => setPage(safePage + 1)}
          >
            Suivant <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </>
  );
}

interface BulkAssignCitiesDialogProps {
  open: boolean;
  onClose: () => void;
  cities: string[];
  /** Effectifs par ville connus (renseignés par les aperçus successifs). */
  cityCounts: Record<string, number>;
  /** Comptes actifs uniquement : un compte désactivé ne peut rien recevoir. */
  activeTeam: TeamUser[];
  disabledTeamCount: number;
  /** L'aperçu renseigne les effectifs par ville : ils servent ensuite au sélecteur. */
  onPreview: (parVille: BulkAssignPreview['parVille']) => void;
  onApplied: (message: string) => void;
}

/** Traduit une erreur d'API en français, en ne divulguant jamais de code brut. */
function bulkAssignErrorMessage(err: unknown): string {
  if (err instanceof TypeError) {
    return "Connexion à l'API impossible. Vérifiez votre accès réseau puis réessayez.";
  }
  if (err instanceof ApiError) {
    const serverMessage = typeof err.payload?.error === 'string' ? err.payload.error : '';
    switch (err.status) {
      case 400:
        return serverMessage
          ? `Villes refusées par le serveur : ${serverMessage}`
          : 'Une ou plusieurs villes sont inconnues de la base. Refermez le sélecteur et choisissez à nouveau.';
      case 403:
        return 'Vos droits ne permettent pas cette affectation en masse (désactivation insuffisante).';
      case 409:
        return 'La base a changé entre-temps : le nombre de prospects ne correspond plus à l’aperçu. Vérifiez de nouveau.';
      case 422:
        return serverMessage
          ? `Plafond dépassé : ${serverMessage}`
          : 'Plafond d’affectation dépassé. Réduisez le nombre de villes avant de réessayer.';
      default:
        return serverMessage || `Erreur serveur (${err.status}).`;
    }
  }
  return err instanceof Error ? err.message : 'Erreur inconnue.';
}

/** Fenêtre d'annulation garantie par `POST /contacts/bulk-assign/:id/undo`. */
export const BULK_UNDO_WINDOW_MS = 5 * 60 * 1000;

/** `mm:ss` restant avant la fin de la fenêtre d'annulation. */
export function formatBulkUndoCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Traduit une erreur de l'affectation par sélection, sans code technique brut. */
export function bulkSelectionErrorMessage(err: unknown): string {
  if (err instanceof TypeError) {
    return "Connexion à l'API impossible. Vérifiez votre accès réseau puis réessayez.";
  }
  if (err instanceof ApiError) {
    const serverMessage = typeof err.payload?.error === 'string' ? err.payload.error : '';
    switch (err.status) {
      case 400:
        return serverMessage || 'Requête refusée : vérifiez le destinataire et le périmètre.';
      case 403:
        return 'Vos droits ne permettent pas cette attribution (réservée à l’administration).';
      case 409:
        return serverMessage
          || 'La base a changé depuis l’aperçu : le nombre de prospects ne correspond plus. Relancez l’aperçu.';
      case 410:
        return serverMessage || 'La fenêtre d’annulation de 5 minutes est écoulée.';
      case 422:
        return serverMessage || 'Le plafond de 5 000 prospects par lot est dépassé : affinez les filtres.';
      default:
        return serverMessage || `Erreur serveur (${err.status}).`;
    }
  }
  return err instanceof Error ? err.message : 'Erreur inconnue.';
}

/** Périmètre sur lequel porte la barre de sélection. */
export type BulkSelectionScope = 'page' | 'filtered';

/** Résultat commun aux deux modes, consommé par la page après confirmation. */
export interface BulkSelectionApplied {
  scope: BulkSelectionScope;
  assignedTo: number | null;
  targetName: string | null;
  changed: number;
  /** Uniquement pour le mode filtré : sert au panneau d'annulation 5 min. */
  batchId: string | null;
}

export interface ContactsAttributionTranslation {
  filters: AttributionFilters;
  /**
   * Filtres de l'écran Contacts que l'API d'affectation par filtres ne sait pas
   * exprimer. Ils sont AFFICHÉS : l'aperçu serveur reste la seule vérité sur le
   * nombre, jamais une estimation locale.
   */
  omitted: string[];
}

interface ContactsFilterInput {
  assigneeFilter: string;
  cityFilter: string;
  activityFilter: string;
  hasSiteFilter: string;
  reachFilter: 'all' | 'true' | 'false';
  search: string;
  stageFilter: string;
  languageFilter: string;
  countryFilter: string;
  dncFilter: string;
  archivedFilter: string;
  calledFilter: string;
  hasReviewsFilter: string;
  minReviews: string;
  minRating: string;
  dueTodayFilter: string;
  hiddenView: boolean;
  currentUserId?: number;
}

/**
 * Traduit les filtres VISIBLES de Contacts vers le vocabulaire fermé de
 * `POST /contacts/bulk-assign/filter/preview`.
 *
 * Le mode « tous les résultats filtrés » ne doit jamais prétendre appliquer un
 * filtre qu'il ignore : les critères non repris sont rendus à l'écran et
 * l'aperçu serveur (qui, lui, voit la base) porte le nombre affiché.
 */
export function contactsAttributionFilters(input: ContactsFilterInput): ContactsAttributionTranslation {
  const filters: AttributionFilters = {};
  const omitted: string[] = [];

  if (input.assigneeFilter !== 'all') {
    if (input.assigneeFilter === SHARED_QUEUE_FILTER_VALUE || input.assigneeFilter === 'none') {
      filters.assignedTo = null;
    } else if (input.assigneeFilter === 'me') {
      if (typeof input.currentUserId === 'number') filters.assignedTo = input.currentUserId;
      else omitted.push('Portefeuille « moi »');
    } else {
      const ownerId = Number(input.assigneeFilter);
      if (Number.isInteger(ownerId) && ownerId > 0) filters.assignedTo = ownerId;
      else omitted.push('Filtre agent');
    }
  }

  if (input.cityFilter !== 'all') filters.city = input.cityFilter;
  if (input.activityFilter !== 'all') filters.activity = input.activityFilter;
  if (input.hasSiteFilter !== 'all') filters.siteStatus = input.hasSiteFilter;
  if (input.reachFilter === 'true') filters.hasPhone = true;
  else if (input.reachFilter === 'false') filters.hasPhone = false;
  if (input.search.trim()) filters.q = input.search.trim();

  if (input.stageFilter !== 'all') omitted.push('Étape');
  if (input.languageFilter !== 'all') omitted.push('Langue');
  if (input.countryFilter !== 'all') omitted.push('Pays');
  if (input.calledFilter !== 'all') omitted.push('Historique d’appel');
  if (input.hasReviewsFilter !== 'all' || input.minReviews !== '') omitted.push('Avis');
  if (input.minRating !== '') omitted.push('Note minimale');
  if (input.dncFilter !== 'exclude') omitted.push(NE_PAS_APPELER);
  if (input.archivedFilter !== 'exclude') omitted.push('Archives');
  if (input.hiddenView) omitted.push('Prospects masqués');
  // La vue par défaut ne porte que sur la journée ; l'API d'affectation, elle,
  // décrit l'état des fiches sans notion de date. Le dire évite de laisser
  // croire que le lot se limite aux lignes « à appeler aujourd'hui ».
  if (input.dueTodayFilter === 'today') omitted.push('Vue « à appeler aujourd’hui »');

  return { filters, omitted };
}

/**
 * Affectation / retrait en masse par ville.
 *
 * Le parcours est volontairement en trois temps, comme la purge de rétention :
 * choix → aperçu dry-run → confirmation explicite. Rien n'est écrit avant le
 * dernier clic, et le nombre confirmé est exactement celui affiché à l'aperçu.
 */
function BulkAssignCitiesDialog({
  open, onClose, cities, cityCounts, activeTeam, disabledTeamCount, onPreview, onApplied,
}: BulkAssignCitiesDialogProps) {
  const [selectedCities, setSelectedCities] = useState<string[]>([]);
  const [step, setStep] = useState<'villes' | 'destinataire'>('villes');
  const [assignee, setAssignee] = useState('');           // '' | 'none' | '<id>'
  /**
   * Quota de distribution, en texte : un champ numérique contrôlé doit
   * accepter un état vide (« pas de quota ») que `number` ne sait pas
   * représenter. La conversion et la validation se font juste en dessous.
   */
  const [limite, setLimite] = useState('');
  const [reassign, setReassign] = useState(false);
  /**
   * Périmètre « site internet ». C'est un filtre de PÉRIMÈTRE, pas un filtre
   * d'affichage : il est envoyé à l'aperçu ET à l'écriture, sinon le nombre
   * confirmé porterait sur un ensemble plus large que celui annoncé.
   */
  const [site, setSite] = useState<FiltreSite>('tous');
  const [preview, setPreview] = useState<BulkAssignPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const previewedKeyRef = useRef('');

  const assignedTo = assignee === '' ? null : assignee === 'none' ? null : Number(assignee);
  const isRemoval = assignee === 'none';

  /**
   * Quota saisi, ou `null` pour « tout le périmètre ».
   *
   * Un quota invalide n'est PAS arrondi ni ignoré : il bloque l'aperçu. La
   * raison est la même que partout ailleurs dans cet écran — un quota ignoré
   * silencieusement se traduirait par une affectation de 1 458 prospects alors
   * que l'administrateur en a tapé 50, et il ne le verrait qu'après.
   */
  const limiteNum = limite.trim() === '' ? null : Number(limite);
  const limiteError = (() => {
    if (limiteNum === null) return null;
    if (!Number.isInteger(limiteNum) || limiteNum <= 0) return 'Indiquez un nombre entier supérieur à 0, ou laissez vide.';
    if (limiteNum > PLAFOND_AFFECTATION) return `Maximum ${PLAFOND_AFFECTATION.toLocaleString('fr-CH')} par opération.`;
    return null;
  })();

  // Une ville peut devenir vide entre deux aperçus (ses prospects ont été
  // archivés entre-temps). Elle reste cochée dans le sélecteur mais ne doit
  // plus partir dans la requête : on la retire du lot réellement envoyé.
  const effectiveCities = useMemo(
    () => selectedCities.filter(c => cityCounts[c] !== 0),
    [selectedCities, cityCounts],
  );
  const droppedCities = selectedCities.length - effectiveCities.length;

  const reset = useCallback(() => {
    setSelectedCities([]);
    setAssignee('');
    setLimite('');
    setReassign(false);
    setSite('tous');
    setPreview(null);
    setPreviewError(null);
    setConfirmOpen(false);
    setApplyError(null);
    setStep('villes');
    seqRef.current++;
    previewedKeyRef.current = '';
  }, []);

  // Fermer sans appliquer ne jette pas les villes saisies : les ressaisir est
  // le reproche numéro un sur un sélecteur de 1 449 entrées.
  const close = () => {
    setPreview(null);
    setPreviewError(null);
    setConfirmOpen(false);
    setApplyError(null);
    setStep('villes');
    seqRef.current++;
    previewedKeyRef.current = '';
    onClose();
  };

  // L'aperçu est déclenché dès que les deux entrées sont réunies, et uniquement
  // à ce moment-là : impossible d'appliquer un nombre jamais vu.
  useEffect(() => {
    if (!open) return;
    if (effectiveCities.length === 0 || assignee === '') {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    // Un quota invalide arrête tout : pas d'aperçu, pas de nombre, pas de clic
    // possible. Une valeur refusée vaut mieux qu'une valeur devinée — deviner
    // « 0 » attribuerait rien, deviner « tout » attribuerait une ville entière.
    if (limiteError !== null) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    // Garde-fou : la même combinaison n'est jamais calculée deux fois de suite
    // (aller-retour dans le sélecteur de villes, retrait d'une ville vide).
    // `reassign` fait partie de la clé : cocher la case change le PÉRIMÈTRE,
    // pas seulement l'intention, donc l'aperçu doit être recalculé.
    const key = `${assignee}|${limiteNum ?? ''}|${site}|${reassign ? 'reassign' : 'protect'}|${[...effectiveCities].sort().join(',')}`;
    if (key === previewedKeyRef.current) return;
    previewedKeyRef.current = key;

    const batch = [...effectiveCities];
    const seq = ++seqRef.current;
    setPreviewing(true);
    setPreviewError(null);
    setPreview(null);
    const handle = setTimeout(async () => {
      try {
        const res = await api.contacts.bulkAssignCitiesPreview({
          cities: batch,
          assignedTo,
          limit: limiteNum,
          reassign,
          site,
        });
        if (seq !== seqRef.current) return;
        setPreview(res);
        onPreview(res.parVille || []);
      } catch (err) {
        if (seq !== seqRef.current) return;
        setPreviewError(bulkAssignErrorMessage(err));
      } finally {
        if (seq === seqRef.current) setPreviewing(false);
      }
    }, 300);
    return () => clearTimeout(handle);
    // `onPreview` est stable côté parent ; il est volontairement hors dépendances
    // pour ne pas relancer l'aperçu à chaque rendu du parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, effectiveCities, assignee, limiteNum, limiteError, site, reassign]);

  const apply = async () => {
    if (!preview) return;
    setApplying(true);
    setApplyError(null);
    try {
      const res = await api.contacts.bulkAssignCities({
        cities: [...effectiveCities],
        assignedTo,
        reassign,
        // Le filtre site repart à l'identique : l'aperçu et l'écriture doivent
        // porter sur le MÊME ensemble, pas seulement sur le même nombre.
        site,
        // Le quota repart à l'identique : l'aperçu et l'écriture doivent
        // sélectionner les mêmes lignes, pas seulement le même nombre.
        limit: limiteNum,
        // Le nombre affiché à l'aperçu est le nombre confirmé : c'est lui que
        // le serveur compare au sien et refuse toute divergence.
        expectedCount: preview.total,
        confirm: true,
      });
      // `updated` est le nombre de lignes RÉELLEMENT écrites : c'est lui qui
      // est affiché. `total` n'est que le compte annoncé par l'aperçu, il peut
      // être plus grand si une autre opération a concurrently modifié la base.
      const done = res.updated;
      onApplied(
        isRemoval
          ? `${done} prospect(s) remis à la file partagée.`
          : `${done} prospect(s) affecté(s) à ${activeTeam.find(u => u.id === assignedTo)?.name ?? 'ce commercial'}.`
      );
      reset();
      onClose();
    } catch (err) {
      const message = bulkAssignErrorMessage(err);
      setApplyError(message);
      // 409 : la base a bougé. On rouvre l'aperçu plutôt que de laisser un
      // nombre faux affiché sous un message d'erreur.
      if (err instanceof ApiError && err.status === 409) {
        seqRef.current++;
        previewedKeyRef.current = '';
        setPreviewing(true);
        try {
          const fresh = await api.contacts.bulkAssignCitiesPreview({
            cities: [...effectiveCities],
            assignedTo,
            limit: limiteNum,
            reassign,
            site,
          });
          setPreview(fresh);
          onPreview(fresh.parVille || []);
        } catch { /* le message d'erreur reste affiché */ } finally {
          setPreviewing(false);
        }
      }
      throw err; // ConfirmDialog garde la boîte ouverte.
    } finally {
      setApplying(false);
    }
  };

  const canPreview = effectiveCities.length > 0 && assignee !== '';
  const stolen = preview?.appartenantAUnAutre ?? 0;
  // `preview.total` EST déjà l'ensemble d'écriture : quand `reassign` est faux,
  // la règle de non-vol est appliquée côté serveur et les prospects d'autrui
  // sont déjà hors du total. Retrancher `stolen` une seconde fois affichait un
  // nombre inférieur à ce que le bouton allait réellement écrire.
  const willMove = preview?.total ?? 0;
  /**
   * « Chez un autre commercial » ne dit pas de qui il s'agit. La répartition
   * vient du serveur, qui nomme les propriétaires réels — y compris le cas
   * déroutant où le portefeuille protégé est celui du SuperAdmin lui-même.
   */
  const proprietairesLabel = (preview?.parProprietaire ?? [])
    .map(p => `${p.nom ?? 'compte supprimé'} (${p.nombre.toLocaleString('fr-CH')})`)
    .join(', ');
  const targetLabel = isRemoval
    ? 'la file partagée (aucun propriétaire)'
    : activeTeam.find(u => u.id === assignedTo)?.name ?? '—';
  const cityLabel = effectiveCities.length === 1
    ? `la ville ${effectiveCities[0]}`
    : `les ${effectiveCities.length} villes sélectionnées`;

  // Trié par TAILLE DU PÉRIMÈTRE, pas par nombre attribué : avec un quota, le
  // quota s'épuise dans les premières villes et les suivantes affichent 0. Les
  // trier par nombre les reléguerait en bas de tableau, où elles disparaissent
  // — alors que ce sont elles qui indiquent où prendre la suite. Sans quota,
  // les deux tris sont identiques.
  const topCities = preview
    ? [...preview.parVille].sort((a, b) => b.disponibles - a.disponibles).slice(0, PREVIEW_CITY_ROWS)
    : [];

  return (
    <>
      <Dialog open={open} onClose={close} className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {step === 'villes' ? 'Affecter des prospects — 1. Villes' : 'Affecter des prospects — 2. Destinataire et aperçu'}
          </DialogTitle>
        </DialogHeader>

        {step === 'villes' ? (
          <>
            <CityPickerPanel
              cities={cities}
              counts={cityCounts}
              selected={selectedCities}
              onChange={(next) => { setSelectedCities(next); setReassign(false); }}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>Annuler</Button>
              <Button type="button" onClick={() => setStep('destinataire')} disabled={effectiveCities.length === 0}>
                Continuer
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <p className="mt-2 text-sm text-muted-foreground">
              Tous les prospects de {cityLabel} vont au même destinataire. Rien n&apos;est écrit avant
              votre confirmation, et l&apos;aperçu ci-dessous est le nombre exact qui sera appliqué.
            </p>

            {/* --- Rappel des villes retenues --- */}
            <div className="mt-4 space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">1. Villes</span>
              <Button
                type="button"
                variant="outline"
                className="w-full justify-between"
                onClick={() => setStep('villes')}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <MapPin className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                  <span className="truncate">
                    {selectedCities.length} ville{selectedCities.length > 1 ? 's' : ''} sélectionnée{selectedCities.length > 1 ? 's' : ''}
                  </span>
                </span>
                <span className="flex-shrink-0 text-xs font-normal opacity-80">Modifier</span>
              </Button>
              <p className="truncate text-xs text-muted-foreground">
                {selectedCities.slice(0, 3).join(', ')}
                {selectedCities.length > 3 && ` +${selectedCities.length - 3} autre${selectedCities.length - 4 > 0 ? 's' : ''}`}
              </p>
              {droppedCities > 0 && (
                <p className="text-xs text-warning">
                  {droppedCities} ville{droppedCities > 1 ? 's' : ''} sans prospect
                  {droppedCities > 1 ? ' ont été écartées' : ' a été écartée'} : rien à y affecter.
                </p>
              )}
            </div>

            {/* --- Site internet : filtre de PÉRIMÈTRE, pas d'affichage --- */}
            <div className="mt-3 space-y-1.5">
              <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Globe className="h-3.5 w-3.5" aria-hidden="true" /> 2. Site internet
              </span>
              <Segmented<FiltreSite>
                ariaLabel="Filtrer les prospects selon la présence d’un site internet"
                value={site}
                onChange={(valeur) => { setSite(valeur); setReassign(false); }}
                options={[
                  { value: 'tous', label: 'Tous' },
                  { value: 'avec', label: 'Avec site' },
                  { value: 'sans', label: 'Sans site' },
                ]}
              />
              <p className="text-xs text-muted-foreground">
                {site === 'avec'
                  ? 'Seuls les prospects dont le site est fonctionnel seront pris en compte.'
                  : site === 'sans'
                    ? 'Seuls les prospects sans site fonctionnel seront pris en compte.'
                    : 'Tous les prospects des villes retenues, avec ou sans site.'}
              </p>
            </div>

            {/* --- Étape 3 : le destinataire --- */}
          <div className="mt-3 space-y-1.5">
            <label htmlFor="bulk-city-assignee" className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Users className="h-3.5 w-3.5" aria-hidden="true" /> 3. Commercial
            </label>
            <Select
              id="bulk-city-assignee"
              value={assignee}
              onChange={(e) => { setAssignee(e.target.value); setReassign(false); }}
            >
              <option value="">Choisir un destinataire…</option>
              <option value="none">File partagée — retirer le propriétaire</option>
              {activeTeam.map(u => (
                <option key={u.id} value={String(u.id)}>{u.name}</option>
              ))}
            </Select>
            <p className="text-xs text-muted-foreground">
              {isRemoval
                ? 'Les prospects perdront leur propriétaire et rejoindront la file partagée.'
                : disabledTeamCount > 0
                  ? `${disabledTeamCount} compte${disabledTeamCount > 1 ? 's' : ''} désactivé${disabledTeamCount > 1 ? 's' : ''} masqué${disabledTeamCount > 1 ? 's' : ''} : un compte désactivé ne peut plus recevoir de prospects.`
                  : 'Les comptes désactivés sont automatiquement exclus de cette liste.'}
            </p>
          </div>

          {/* --- Combien : le quota de distribution ---
              Vide = tout le périmètre, comportement inchangé pour qui ne s'en
              sert pas. Renseigné = un volume choisi (« 50 pour celui-ci »),
              pris ville par ville dans l'ordre choisi puis par identifiant
              croissant. C'est cet ordre qui rend le geste répétable : « 50 de
              plus » prend les 50 suivants au lieu de repiocher au hasard. */}
          <div className="mt-3 space-y-1.5">
            <label htmlFor="bulk-city-limit" className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Hash className="h-3.5 w-3.5" aria-hidden="true" /> 4. Nombre de prospects
            </label>
            <Input
              id="bulk-city-limit"
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              placeholder="Tous (aucune limite)"
              value={limite}
              onChange={(e) => { setLimite(e.target.value); setReassign(false); }}
              aria-invalid={limiteError !== null}
            />
            <p className={limiteError ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
              {limiteError ?? (limite.trim() === ''
                ? 'Laissez vide pour attribuer tout ce que les villes retenues contiennent.'
                : 'Pris ville par ville dans l’ordre choisi : relancer le même nombre attribue les suivants, sans doublon ni trou.')}
            </p>
          </div>

          {/* --- Étape 3 : l'aperçu, obligatoire --- */}
          <div className="mt-4 space-y-1.5">
            <span className="block text-xs font-medium text-muted-foreground">5. Aperçu</span>

            {!canPreview && (
              <p className="rounded-md border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">
                Choisissez au moins une ville et un destinataire : le nombre exact s’affichera ici.
              </p>
            )}

            {canPreview && previewing && (
              <p className="flex items-center justify-center gap-2 rounded-md border px-3 py-4 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Calcul de l’aperçu…
              </p>
            )}

            {canPreview && !previewing && previewError && (
              <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-3 text-sm text-destructive">
                {previewError}
              </p>
            )}

            {canPreview && !previewing && preview && (
              <div className="space-y-3 rounded-md border p-3">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="text-2xl font-bold tabular-nums">{preview.total.toLocaleString('fr-CH')}</span>
                  <span className="text-sm text-muted-foreground">
                    prospect{preview.total > 1 ? 's' : ''} sur {cityLabel}
                  </span>
                </div>

                {preview.site !== 'tous' && (
                  <p className="text-xs text-muted-foreground">
                    Périmètre : {preview.site === 'avec' ? 'prospects avec site fonctionnel' : 'prospects sans site fonctionnel'} uniquement.
                  </p>
                )}

                {/* Le quota a-t-il tronqué ? Sans cette ligne, « 50 » se lit
                    comme « ces villes contiennent 50 prospects », et
                    l'administrateur croit avoir tout distribué. */}
                {preview.limite !== null && (
                  <p className="text-xs text-muted-foreground">
                    {preview.total < preview.disponiblesTotal
                      ? `Limité à ${preview.limite.toLocaleString('fr-CH')} : ${preview.disponiblesTotal.toLocaleString('fr-CH')} prospects sont disponibles dans les villes retenues. Les suivants resteront à attribuer.`
                      : `Sous la limite demandée (${preview.limite.toLocaleString('fr-CH')}) : les villes retenues n’en contiennent que ${preview.disponiblesTotal.toLocaleString('fr-CH')}.`}
                  </p>
                )}

                {/* Répartition : les quatre cases sont toujours remplies, pas de grille étirée. */}
                <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                  <PreviewStat label="Sans propriétaire" value={preview.sansProprietaire} hint="prêts à être pris" />
                  <PreviewStat label="Déjà chez ce commercial" value={preview.dejaAuRepVise} hint="inchangés" />
                  <PreviewStat
                    label="Chez un autre propriétaire"
                    value={preview.appartenantAUnAutre}
                    hint={preview.appartenantAUnAutre > 0
                      ? (reassign ? 'inclus dans l’aperçu' : 'exclus de l’aperçu')
                      : 'rien à reprendre'}
                    tone={preview.appartenantAUnAutre > 0 ? 'warning' : 'muted'}
                  />
                  <PreviewStat label="Archives exclus" value={preview.archivesExclus} hint="hors périmètre" />
                </div>

                {topCities.length > 0 && (
                  <div>
                    {/* tableLayout:fixed => chaque ligne démarre au même x, quelle que soit
                        la longueur du nom de la ville. */}
                    <Table
                      caption="Répartition des prospects disponibles par ville."
                      density="compact"
                      containerClassName="rounded-md border"
                      className="text-sm"
                      style={{ tableLayout: 'fixed', minWidth: 320 }}
                    >
                      <TableHeader>
                        <TableRow className="border-b">
                          <TableHead className="px-3 py-1.5 text-left text-xs font-medium text-muted-foreground">Ville</TableHead>
                          <TableHead className="w-28 px-3 py-1.5 text-right text-xs font-medium text-muted-foreground">Prospects</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {topCities.map(c => (
                          <TableRow key={c.ville} className="border-b last:border-b-0">
                            <TableCell className="px-3 py-1.5"><span className="block truncate">{c.ville}</span></TableCell>
                            <TableCell className="px-3 py-1.5 text-right tabular-nums">
                              {c.nombre.toLocaleString('fr-CH')}
                              {c.disponibles > c.nombre && (
                                <span className="text-xs text-muted-foreground"> sur {c.disponibles.toLocaleString('fr-CH')}</span>
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                    {preview.parVille.length > PREVIEW_CITY_ROWS && (
                      <p className="border-t px-3 py-1.5 text-xs text-muted-foreground">
                        … et {preview.parVille.length - PREVIEW_CITY_ROWS} autre{preview.parVille.length - PREVIEW_CITY_ROWS > 1 ? 's' : ''} ville{preview.parVille.length - PREVIEW_CITY_ROWS > 1 ? 's' : ''} ({effectiveCities.length} au total).
                      </p>
                    )}
                  </div>
                )}

                {/* Le point de sûreté : on nomme le risque avant de le proposer. */}
                {stolen > 0 && (
                  <label
                    className={cn(
                      'flex cursor-pointer items-start gap-2.5 rounded-md border p-3 text-sm',
                      reassign ? 'border-warning bg-warning/5' : 'border-warning/50',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={reassign}
                      onChange={(e) => setReassign(e.target.checked)}
                      className="mt-0.5 rounded"
                    />
                    <span>
                      <span className="flex items-center gap-1.5 font-medium">
                        <ShieldAlert className="h-4 w-4 text-warning" aria-hidden="true" />
                        Reprendre les {stolen.toLocaleString('fr-CH')} prospects déjà attribués
                      </span>
                      <span className="mt-1 block text-muted-foreground">
                        {proprietairesLabel && (
                          <>Ils appartiennent à {proprietairesLabel}. </>
                        )}
                        {reassign ? (
                          <>
                            Ils seront repris à leur propriétaire actuel : l’aperçu ci-dessus les inclut
                            déjà ({preview.total.toLocaleString('fr-CH')} au total).
                          </>
                        ) : (
                          <>
                            Sans cette case, ils restent à leur propriétaire actuel et ne sont pas
                            touchés : {willMove.toLocaleString('fr-CH')} prospect{willMove > 1 ? 's' : ''} seront
                            traités. Avec elle, les {stolen.toLocaleString('fr-CH')} changent de propriétaire.
                          </>
                        )}
                      </span>
                    </span>
                  </label>
                )}

                {isRemoval && (
                  <p className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/5 p-3 text-sm">
                    <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-warning" aria-hidden="true" />
                    <span>
                      Ces prospects retournent à la <strong>file partagée</strong> : plus personne n’en a la charge,
                      ils redeviennent les premiers que l’équipe prendra.
                    </span>
                  </p>
                )}

                {preview.total === 0 && (
                  <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
                    Aucun prospect ne correspond à ces villes. Choisissez d’autres villes.
                  </p>
                )}

                {/* Le serveur rédigge lui-même l'avertissement à partir des
                    chiffres réels (portefeuilles strangers, cible désactivée,
                    plafond) : il est affiché tel quel plutôt que recalculé
                    côté interface, qui n'a pas les mêmes données. */}
                {preview.avertissement && (
                  <p
                    role="alert"
                    className={cn(
                      'rounded-md border px-3 py-2 text-sm',
                      preview.depassePlafond || stolen > 0
                        ? 'border-warning/50 bg-warning/5 text-warning'
                        : 'border-muted-foreground/30 bg-muted/5 text-muted-foreground',
                    )}
                  >
                    {preview.avertissement}
                  </p>
                )}
              </div>
            )}
          </div>

          {applyError && (
            <p role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {applyError}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>Annuler</Button>
            <Button
              type="button"
              onClick={() => setConfirmOpen(true)}
              // `depassePlafond` est calculé par le serveur à partir des MÊMES
              // prédicats que l'application : sans ce garde, l'utilisateur
              // confirmait une opération que le serveur refuse d'office en
              // 422, et le message d'erreur n'arrivait qu'après la confirmation.
              disabled={
                !preview || previewing || preview.total === 0 || applying
                || preview.depassePlafond
              }
            >
              {preview?.depassePlafond
                ? `Plafond dépassé (${preview.total.toLocaleString('fr-CH')} > ${preview.plafond.toLocaleString('fr-CH')})`
                : isRemoval
                  ? `Retirer ${preview ? preview.total.toLocaleString('fr-CH') : ''} prospects…`
                  : `Affecter ${preview ? preview.total.toLocaleString('fr-CH') : ''} prospects…`}
            </Button>
          </DialogFooter>
          </>
        )}
      </Dialog>

      {/* Deuxième temps : confirmation explicite, comme la purge de rétention. */}
      <ConfirmDialog
        open={confirmOpen && !!preview}
        title={isRemoval ? 'Confirmer le retrait ?' : 'Confirmer l’affectation ?'}
        description={preview
          ? [
              // L'erreur d'application vit DANS la confirmation : la boîte reste
              // ouverte en cas d'échec, un message hors de la boîte serait invisible.
              applyError || '',
              `${preview.total.toLocaleString('fr-CH')} prospect${preview.total > 1 ? 's' : ''} de ${cityLabel} ${isRemoval ? 'vont retourner à la file partagée' : `seront affectés à ${targetLabel}`}.`,
              stolen > 0
                ? (reassign
                  ? `Dont ${stolen.toLocaleString('fr-CH')} déjà attribués${proprietairesLabel ? ` à ${proprietairesLabel}` : ''}, repris par cette opération.`
                  : `${stolen.toLocaleString('fr-CH')} prospects déjà attribués resteront à leur propriétaire actuel (non touchés).`)
                : '',
              preview.archivesExclus > 0
                ? `${preview.archivesExclus.toLocaleString('fr-CH')} prospect(s) archivé(s) sont exclus de l’opération.`
                : '',
            ].filter(Boolean).join('\n')
          : ''}
        confirmLabel={isRemoval ? 'Retirer les prospects' : 'Affecter les prospects'}
        destructive={reassign || isRemoval}
        onConfirm={apply}
        onClose={() => setConfirmOpen(false)}
      />
    </>
  );
}

function PreviewStat({
  label, value, hint, tone = 'default',
}: { label: string; value: number; hint: string; tone?: 'default' | 'warning' | 'muted' }) {
  return (
    <div className={cn(
      'min-w-0 rounded-md border p-2.5',
      tone === 'warning' && value > 0 ? 'border-warning/60 bg-warning/5' : '',
      tone === 'muted' && 'opacity-70',
    )}>
      <p className="truncate text-xs text-muted-foreground" title={label}>{label}</p>
      <p className={cn(
        'mt-0.5 text-lg font-semibold tabular-nums',
        tone === 'warning' && value > 0 && 'text-warning',
      )}>
        {value.toLocaleString('fr-CH')}
      </p>
      <p className="truncate text-xs text-muted-foreground" title={hint}>{hint}</p>
    </div>
  );
}

interface BulkAssignSelectionDialogProps {
  open: boolean;
  onClose: () => void;
  scope: BulkSelectionScope;
  /** Mode page uniquement : les fiches cochées, transmises à `PUT /bulk-assign`. */
  selectedIds: number[];
  selectedCount: number;
  /** Filtres Contacts traduits pour l'API d'affectation par filtres. */
  filters: AttributionFilters;
  /** Agents ACTIFS et de rôle `agent` : jamais un admin, jamais un désactivé. */
  agents: TeamUser[];
  omittedFilters: string[];
  onApplied: (result: BulkSelectionApplied) => void;
}

/**
 * Confirmation d'une affectation ou d'un retrait depuis la barre de sélection.
 *
 * Deux modes, un seul parcours de confirmation :
 *   • « page » : les ids cochés partent à `PUT /contacts/bulk-assign` ;
 *   • « filtré » : l'aperçu serveur de `POST /contacts/bulk-assign/filter/preview`
 *     fixe le nombre exact, puis `PUT /contacts/bulk-assign/filter` l'applique.
 *
 * Dans le mode filtré seulement, l'admin peut demander la reprise des fiches
 * déjà travaillées. Les fiches archivées et celles d'un autre agent restent
 * protégées : le dialogue le dit AVANT le clic, pas après.
 */
export function BulkAssignSelectionDialog({
  open, onClose, scope, selectedIds, selectedCount, filters, agents, omittedFilters, onApplied,
}: BulkAssignSelectionDialogProps) {
  const [target, setTarget] = useState(''); // '' | 'none' | '<id>'
  const [reassignWorked, setReassignWorked] = useState(false);
  const [preview, setPreview] = useState<{ data: BulkAssignFilterPreview; key: string } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const filteredScope = scope === 'filtered';
  const targetId: number | null = target === '' || target === 'none' ? null : Number(target);
  const isRemoval = target === 'none';
  const selectedAgent = useMemo(
    () => agents.find((agent) => String(agent.id) === target) ?? null,
    [agents, target],
  );
  const previewKey = useMemo(
    () => JSON.stringify({ filters, target: target === '' ? null : target, reassignWorked }),
    [filters, target, reassignWorked],
  );

  // Chaque ouverture repart d'un destinataire vierge : un agent choisi lors
  // d'une opération précédente ne doit jamais rester sélectionné par inertie.
  useEffect(() => {
    if (!open) return;
    setTarget('');
    setReassignWorked(false);
    setPreview(null);
    setPreviewError(null);
    setApplyError(null);
    setApplying(false);
    seqRef.current++;
  }, [open]);

  // Aperçu automatique du mode filtré, dès que le destinataire est connu.
  // `reassignWorked` fait partie de la clé : cocher la case change le
  // PÉRIMÈTRE, donc le nombre affiché doit être recalculé.
  useEffect(() => {
    if (!open || !filteredScope || target === '') {
      seqRef.current++;
      setPreview(null);
      setPreviewError(null);
      setPreviewing(false);
      return;
    }
    const key = previewKey;
    const seq = ++seqRef.current;
    setPreviewing(true);
    setPreviewError(null);
    setPreview(null);
    const handle = window.setTimeout(async () => {
      try {
        const data = await api.contacts.bulkAssignFilterPreview({
          filters,
          assignedTo: targetId,
          reassignWorked,
        });
        if (seq !== seqRef.current) return;
        setPreview({ data, key });
      } catch (err) {
        if (seq !== seqRef.current) return;
        setPreviewError(bulkSelectionErrorMessage(err));
      } finally {
        if (seq === seqRef.current) setPreviewing(false);
      }
    }, 250);
    return () => window.clearTimeout(handle);
  }, [open, filteredScope, previewKey, filters, targetId, reassignWorked]);

  const previewMatches = preview !== null && preview.key === previewKey;
  const canApply =
    target !== ''
    && !applying
    && (filteredScope
      ? previewMatches
        && preview !== null
        && preview.data.assignable > 0
        && !preview.data.overCap
        && !previewing
      : selectedCount > 0);

  const apply = async () => {
    if (!canApply) return;
    setApplying(true);
    setApplyError(null);
    try {
      if (filteredScope) {
        if (!preview || !previewMatches) return;
        const result = await api.contacts.bulkAssignFilter({
          filters,
          assignedTo: targetId,
          expectedCount: preview.data.assignable,
          confirm: true,
          reassignWorked,
        });
        onApplied({
          scope,
          assignedTo: targetId,
          targetName: selectedAgent?.name ?? null,
          changed: result.changed,
          batchId: result.batchId,
        });
      } else {
        await api.contacts.bulkAssign(selectedIds, targetId);
        // Le mode ids ne renvoie pas de lot annulable : on rapporte le nombre
        // de fiches CONFIRMÉES par l'admin, toutes désormais chez ce
        // propriétaire (ou hors portefeuille).
        onApplied({
          scope,
          assignedTo: targetId,
          targetName: selectedAgent?.name ?? null,
          changed: selectedCount,
          batchId: null,
        });
      }
      onClose();
    } catch (err) {
      const message = bulkSelectionErrorMessage(err);
      setApplyError(message);
      // 409/422 : le périmètre affiché n'est plus valide. Le retirer évite de
      // laisser un nombre faux sous un bouton encore cliquable.
      if (err instanceof ApiError && (err.status === 409 || err.status === 422)) {
        setPreview(null);
      }
    } finally {
      setApplying(false);
    }
  };

  const summary = (() => {
    if (target === '') return 'Choisissez un destinataire pour continuer.';
    if (filteredScope && !previewMatches) {
      return previewing ? 'Calcul de l’aperçu…' : 'Aperçu à relancer avant de confirmer.';
    }
    const count = filteredScope ? preview?.data.assignable ?? 0 : selectedCount;
    const noun = `${count.toLocaleString('fr-CH')} prospect${count > 1 ? 's' : ''}`;
    if (isRemoval) return `${noun} → retour à la file partagée.`;
    return `${noun} → ${selectedAgent?.name ?? 'l’agent choisi'}.`;
  })();

  return (
    <Dialog open={open} onClose={onClose} className="max-w-xl">
      <DialogHeader>
        <DialogTitle>
          {isRemoval ? 'Retirer des prospects du portefeuille' : 'Attribuer des prospects'}
        </DialogTitle>
      </DialogHeader>

      <div className="mt-4 space-y-4 text-sm">
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2.5">
          {filteredScope ? (
            <>
              <p className="font-medium">Périmètre filtré</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {preview
                  ? `${preview.data.matched.toLocaleString('fr-CH')} résultat(s) filtré(s) ; `
                    + `${preview.data.assignable.toLocaleString('fr-CH')} assignable(s).`
                  : 'L’aperçu serveur s’affiche dès qu’un destinataire est choisi.'}
              </p>
            </>
          ) : (
            <p className="font-medium">
              {selectedCount.toLocaleString('fr-CH')} prospect{selectedCount > 1 ? 's' : ''} coché
              {selectedCount > 1 ? 's' : ''} dans la sélection
            </p>
          )}
        </div>

        <div>
          <label htmlFor="bulk-selection-target" className="text-sm font-medium">
            Destinataire
          </label>
          <Select
            id="bulk-selection-target"
            className="mt-1"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">Choisir un agent…</option>
            {agents.map((agent) => (
              <option key={agent.id} value={String(agent.id)}>
                {agent.name}
                {typeof agent.prospectsActifs === 'number'
                  ? ` — ${agent.prospectsActifs.toLocaleString('fr-CH')} prospect(s) actif(s)`
                  : ''}
              </option>
            ))}
            <option value="none">Personne (retour à la file partagée)</option>
          </Select>
          {agents.length === 0 && (
            <p className="mt-1 text-xs text-warning">
              Aucun agent actif : activez un compte de rôle « agent » avant de lui confier des
              prospects.
            </p>
          )}
          {selectedAgent && typeof selectedAgent.prospectsActifs === 'number' && (
            <p className="mt-1 text-xs text-muted-foreground">
              Portefeuille actuel de {selectedAgent.name} :{' '}
              <span className="font-medium tabular-nums text-foreground">
                {selectedAgent.prospectsActifs.toLocaleString('fr-CH')}
              </span>{' '}
              prospect(s) actif(s).
            </p>
          )}
          {isRemoval && (
            <p className="mt-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
              Les prospects sélectionnés n’auront plus de propriétaire : ils reviendront dans la
              file partagée.
            </p>
          )}
        </div>

        {filteredScope && (
          <>
            <div className="rounded-md border border-border px-3 py-2.5">
              <p className="text-sm text-foreground">
                Par défaut, les prospects <strong>déjà travaillés</strong> (appel, affaire, RDV,
                session, claim actif) sont ignorés. Les prospects archivés et ceux détenus par un
                autre agent restent protégés.
              </p>
              <label
                htmlFor="bulk-selection-reassign-worked"
                className="mt-2 flex cursor-pointer items-center gap-2 text-sm"
              >
                <input
                  id="bulk-selection-reassign-worked"
                  type="checkbox"
                  checked={reassignWorked}
                  onChange={(event) => setReassignWorked(event.target.checked)}
                  className="h-4 w-4 rounded border-input accent-primary"
                />
                Réassigner les prospects travaillés
              </label>
            </div>

            {previewError && (
              <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {previewError}
              </p>
            )}

            {previewing && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground" aria-live="polite">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Calcul de l’aperçu…
              </p>
            )}

            {preview && (
              <div className="space-y-2" data-testid="bulk-selection-preview">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  <PreviewStat label="Filtrés" value={preview.data.matched} hint="périmètre serveur" />
                  <PreviewStat
                    label="Assignables"
                    value={preview.data.assignable}
                    hint="seront modifiés"
                    tone={preview.data.assignable > 0 ? 'default' : 'warning'}
                  />
                  <PreviewStat
                    label="Déjà travaillés"
                    value={preview.data.protected.worked}
                    hint={reassignWorked ? 'inclus' : 'ignorés'}
                    tone="warning"
                  />
                  <PreviewStat label="Archivés exclus" value={preview.data.protected.archived} hint="jamais déplacés" />
                  <PreviewStat label="Autre portefeuille" value={preview.data.protected.otherOwner} hint="protégés" tone="warning" />
                </div>
                {preview.data.overCap && (
                  <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                    Le périmètre dépasse le plafond de {preview.data.cap.toLocaleString('fr-CH')} prospects :
                    affinez les filtres avant de confirmer.
                  </p>
                )}
                {preview.data.assignable === 0 && (
                  <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
                    Aucun prospect assignable : tous les prospects filtrés sont protégés.
                  </p>
                )}
              </div>
            )}

            {omittedFilters.length > 0 && (
              <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                Critères de l’écran non repris par l’aperçu serveur : {omittedFilters.join(', ')}.
                Le nombre ci-dessus fait foi et peut donc être plus large que la page affichée.
              </p>
            )}
          </>
        )}

        {!filteredScope && (
          <p className="text-xs text-muted-foreground">
            Seuls les {selectedCount.toLocaleString('fr-CH')} prospects cochés seront touchés ;
            aucun autre prospect ne sera modifié.
          </p>
        )}

        {applyError && (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {applyError}
          </p>
        )}

        <div className="rounded-md border border-primary/40 bg-primary/5 px-3 py-2.5" aria-live="polite">
          <p className="text-sm font-medium">{summary}</p>
        </div>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={applying}>
          Annuler
        </Button>
        <Button
          type="button"
          variant={isRemoval ? 'destructive' : 'default'}
          onClick={() => void apply()}
          disabled={!canApply}
          loading={applying}
        >
          {isRemoval ? 'Confirmer le retrait' : 'Confirmer l’attribution'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Traduit une erreur d'API en français, en ne divulguant jamais de code brut. */
export function listLoadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return 'Trop de requêtes : patientez quelques secondes avant de réessayer.';
    }
    if (error.status >= 500) {
      return 'Le serveur a rencontré une erreur. Vos données n’ont pas été modifiées.';
    }
    const serverMessage = typeof error.payload?.error === 'string' ? error.payload.error : '';
    return serverMessage || `Le chargement des prospects a échoué (HTTP ${error.status}).`;
  }
  if (error instanceof TypeError) {
    return 'Connexion au serveur impossible. Vérifiez votre réseau puis réessayez.';
  }
  return error instanceof Error && error.message ? error.message : 'Le chargement des prospects a échoué.';
}

/**
 * État d'affichage de la liste — et l'ordre des priorités est le correctif :
 *
 * une ERREUR de chargement passe AVANT le vide. Avant, `loadContacts` avalait
 * l'échec (`console.error`) et la page affichait « Aucun prospect » : un
 * serveur en panne se lisait comme un portefeuille vide, et l'utilisateur
 * appelait son administrateur pour un problème qui n'existait pas.
 */
export type ProspectsListState = 'loading' | 'error' | 'empty' | 'table';

export function prospectsListState(
  loading: boolean,
  count: number,
  error: string | null,
): ProspectsListState {
  if (loading && count === 0) return 'loading';
  if (error && count === 0) return 'error';
  return count === 0 ? 'empty' : 'table';
}

/** Bandeau d'erreur PERSISTANT de la liste, avec reprise explicite. */
export function ProspectsListErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-destructive"
    >
      <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold">Impossible de charger les prospects</p>
        <p className="text-sm">{message}</p>
      </div>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        <RefreshCw className="h-3.5 w-3.5 mr-1" aria-hidden="true" /> Réessayer
      </Button>
    </div>
  );
}

/** Onglets de l'écran Prospects — deep-linkés comme les autres écrans. */
export const CONTACTS_TABS = PAGE_TABS.contacts;
export type ContactsTab = TabOf<'contacts'>;

const CONTACTS_TAB_ITEMS: Array<{
  id: ContactsTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'prospects', label: 'Mes prospects', icon: Users },
  { id: 'equipe', label: 'Équipe', icon: ShieldCheck },
];

/**
 * VUE ÉQUIPE DU MANAGER — LECTURE SEULE.
 *
 * Elle ne rend AUCUNE action d'écriture : ni édition, ni masquage, ni
 * attribution. Les données viennent exclusivement de `GET /api/manager/contacts`
 * (scope département + pays, portefeuilles des agents uniquement). Un manager
 * qui veut agir sur SES fiches reste sur l'onglet « Mes prospects ».
 */
export function ManagerTeamProspectsView({
  contacts,
  loading = false,
  error = null,
  search = '',
  onSearchChange,
  onRetry,
}: {
  contacts: ManagerContactView[];
  loading?: boolean;
  error?: string | null;
  search?: string;
  onSearchChange?: (value: string) => void;
  onRetry?: () => void;
}) {
  const needle = search.trim().toLowerCase();
  const visible = needle
    ? contacts.filter((contact) =>
      contact.businessName.toLowerCase().includes(needle)
      || (contact.city ?? '').toLowerCase().includes(needle)
      || (contact.phone ?? '').toLowerCase().includes(needle)
      || (contact.agentName ?? '').toLowerCase().includes(needle))
    : contacts;

  return (
    <div className="space-y-3" data-testid="manager-team-prospects" data-readonly="true">
      <div
        role="status"
        data-testid="manager-team-readonly"
        className="flex items-start gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-3"
      >
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-sm font-medium">Vue équipe — lecture seule</p>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Vous consultez les portefeuilles des agents de votre périmètre. Aucune édition,
            aucun masquage et aucune attribution ne sont possibles depuis cet onglet.
            Pour travailler vos propres fiches, ouvrez « Mes prospects ».
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 sm:min-w-[240px]">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            placeholder="Rechercher un prospect, une ville, un commercial…"
            aria-label="Rechercher dans le portefeuille de l’équipe"
            value={search}
            onChange={(event) => onSearchChange?.(event.target.value)}
            className="pl-9"
          />
        </div>
        {onRetry && (
          <Button type="button" size="sm" variant="outline" onClick={onRetry} loading={loading}>
            <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Actualiser
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          {visible.length.toLocaleString('fr-CH')} prospect{visible.length > 1 ? 's' : ''}
        </span>
      </div>

      {error && contacts.length > 0 && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          Actualisation impossible : {error}. Les lignes affichées sont les dernières reçues.
        </p>
      )}

      {error && contacts.length === 0 ? (
        <ErrorState
          title="Impossible de charger les prospects de l’équipe"
          description={error}
          onRetry={onRetry}
        />
      ) : loading && contacts.length === 0 ? (
        <div className="space-y-2">
          <Skeleton variant="row" />
          <Skeleton variant="row" />
          <Skeleton variant="row" />
        </div>
      ) : visible.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          Aucun prospect dans le périmètre de votre équipe.
        </p>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table
              caption="Prospects de l’équipe — lecture seule."
              className="min-w-[720px] text-sm"
            >
              <TableHeader>
                <TableRow className="border-b">
                  <TableHead className="px-3 text-left font-medium text-muted-foreground">Prospect</TableHead>
                  <TableHead className="px-3 text-left font-medium text-muted-foreground">Ville</TableHead>
                  <TableHead className="px-3 text-left font-medium text-muted-foreground">{ÉTAPE}</TableHead>
                  <TableHead className="px-3 text-left font-medium text-muted-foreground">Commercial</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((contact) => (
                  <TableRow key={contact.id}>
                    <TableCell className="px-3 py-[var(--cell-py)]">
                      <span className="font-medium">{contact.businessName}</span>
                      <p className="text-xs text-muted-foreground">{contact.phone ?? 'Sans téléphone'}</p>
                    </TableCell>
                    <TableCell className="px-3 py-[var(--cell-py)]">
                      {contact.city ?? '—'} · {contact.country}
                    </TableCell>
                    <TableCell className="px-3 py-[var(--cell-py)]">
                      <StageBadge stage={contact.stage} />
                    </TableCell>
                    <TableCell className="px-3 py-[var(--cell-py)]">
                      {contact.agentName ?? '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {contacts.length >= 200 && (
        <p className="text-xs text-muted-foreground">
          Fenêtre limitée aux 200 prospects les plus récents. Affinez la recherche pour
          retrouver une fiche plus ancienne.
        </p>
      )}
    </div>
  );
}

/** Conteneur : charge le scope équipe du manager à l'ouverture de l'onglet. */
export function ManagerTeamProspects() {
  const [contacts, setContacts] = useState<ManagerContactView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.manager.contacts({ limit: 200 });
      setContacts(result.contacts ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement des prospects de l’équipe impossible');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <ManagerTeamProspectsView
      contacts={contacts}
      loading={loading}
      error={error}
      search={search}
      onSearchChange={setSearch}
      onRetry={() => { void load(); }}
    />
  );
}

export function ContactsPage() {
  const { toast } = useToast();
  const navigate = useNavigate();
  const user = currentUser() || {};
  const isAdmin = isAdminUser();
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [total, setTotal] = useState(0);
  // Filters live in the URL so Back, refresh and sharing a link all behave.
  const [searchParams, setSearchParams] = useSearchParams();
  // MP-2 — le manager « player-coach » a deux lectures du même écran :
  // « Mes prospects » (son portefeuille, actions normales) et « Équipe »
  // (lecture seule via /manager/contacts). Les autres rôles gardent l'écran
  // historique, sans onglets.
  const isManagerRole = isManager(currentUser());
  const tab: ContactsTab = readTab('contacts', searchParams);
  const selectTab = (next: ContactsTab) =>
    setSearchParams((prev) => withTab('contacts', prev, next));

  const patch = useCallback((changes: Record<string, string | null>) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      for (const [key, value] of Object.entries(changes)) {
        if (value === null || value === '' || value === 'all') next.delete(key);
        else next.set(key, value);
      }
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  /**
   * `reach` est le SEUL filtre dont la valeur « aucun filtre » (`all`) doit
   * SURVIVRE dans l'URL.
   *
   * Pour un rep, la valeur par défaut est `true` (les prospects joignables) :
   * `patch()` supprime la clé quand la valeur vaut `all`, et la clé absente
   * retombe alors sur ce défaut. Concrètement, le bouton « Tous » du sélecteur
   * de joignabilité ne changeait RIEN à l'écran pour un rep : la vue restait
   * filtrée sur les joignables, et l'interface affichait « Tous » comme actif.
   * Un filtre qui ne filtre pas est un filtre qui ment.
   *
   * Ici, `all` est écrit tel quel dans l'URL : l'absence de paramètre garde
   * son sens de « valeur par défaut », et `all` devient un choix explicite.
   */
  const patchReach = useCallback((value: 'all' | 'true' | 'false') => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      next.set('reach', value);
      // Changer un filtre repart de la première page et abandonne le préréglage
      // actif : les deux sont des filtres, les garder ensemble produirait une
      // combinaison que l'utilisateur n'a jamais demandée.
      next.delete('preset');
      next.delete('page');
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const urlStr = (key: string, fallback: string) => searchParams.get(key) ?? fallback;

  const page = Math.max(1, Number(searchParams.get('page')) || 1);
  const search = urlStr('q', '');
  const stageFilter = urlStr('stage', 'all');
  const activityFilter = urlStr('activity', 'all');
  const minRating = urlStr('minRating', '');
  const hasSiteFilter = urlStr('hasSite', 'all');
  const cityFilter = urlStr('city', 'all');
  const countryFilter = urlStr('country', 'all');
  const languageFilter = urlStr('language', 'all');
  const hasReviewsFilter = urlStr('hasReviews', 'all');
  const minReviews = urlStr('minReviews', '');
  const activePreset = searchParams.get('preset');
  const dncFilterUrl = urlStr('dnc', 'exclude');
  const calledFilter = urlStr('called', 'all');
  const archivedFilter = urlStr('archived', 'exclude');
  // Lot 3 — la vue par défaut est « à appeler », et « masqués » est une vue à
  // part qui ignore ce filtre pour permettre de tout rétablir.
  const hiddenView = searchParams.get('hidden') === 'only';
  const dueTodayFilter = hiddenView ? 'all' : urlStr('dueToday', 'today');
  /**
   * Téléphone attendu par la VUE, pas par le rôle :
   *   • « À appeler » → avec téléphone, pour que la liste soit appelable ;
   *   • « Tous » / masqués → tous, sinon la vue mentirait sur ce qu'elle montre.
   * Les liens entrants qui fixent `reach` (ex. sans téléphone) restent
   * prioritaires : ce défaut ne s'applique qu'en l'absence de paramètre.
   */
  const defaultReach: 'all' | 'true' | 'false' = dueTodayFilter === 'today' ? 'true' : 'all';
  const reachFilter = urlStr('reach', defaultReach) as 'all' | 'true' | 'false';
  // `?assignedTo=` vit dans l'URL : un lien copié, un signet ou une session
  // vieille peut le laisser à `unassigned` pour un rep qui n'a plus le droit de
  // le choisir. On le neutralise ICI, avant qu'il n'atteigne la requête — sinon
  // la table revient vide et le compteur affiche 0, sans explication possible :
  // le sélecteur qui produirait ce filtre n'est pas rendu à l'écran.
  const assigneeFilter = ownerFilterFor(searchParams.get('assignedTo'), isAdmin);

  // Any filter change resets to page 1; a page change keeps the filters.
  const setPage = useCallback((value: number) => {
    patch({ page: value === 1 ? null : String(value) });
  }, [patch]);
  const setSearch = useCallback((value: string) => patch({ q: value || null, page: null }), [patch]);
  const [activities, setActivities] = useState<string[]>([]);
  const [cities, setCities] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  /**
   * Échec de CHARGEMENT de la liste. Distinct d'une liste vide : il reste
   * affiché (bandeau + « Réessayer ») tant qu'un rechargement n'a pas réussi,
   * et il ne doit JAMAIS se transformer en « aucun prospect ».
   */
  const [listError, setListError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingContact, setEditingContact] = useState<Contact | null>(null);
  // Panneau latéral « Vue prospect » (Lot 3) : ouvert par le NOM de la ligne.
  const [drawerContact, setDrawerContact] = useState<Contact | null>(null);
  const [drawerTab, setDrawerTab] = useState<ProspectDrawerTab>('overview');
  const [drawerRefresh, setDrawerRefresh] = useState(0);
  const [archiveTarget, setArchiveTarget] = useState<number | null>(null);
  const [confirmBulkArchive, setConfirmBulkArchive] = useState(false);
  const sortField = urlStr('sortBy', 'opportunity');
  const sortDir = urlStr('sortDir', 'desc') as 'asc' | 'desc';
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  // Masquage : préférence SERVEUR par utilisateur (Lot 3), plus jamais le
  // localStorage. `hiddenIds` ne sert qu'à savoir quel libellé afficher
  // (« Masquer » / « Rétablir ») ; l'exclusion réelle est faite par l'API.
  const [hiddenIds, setHiddenIds] = useState<Set<number>>(new Set());
  const [hiddenCount, setHiddenCount] = useState(0);
  const [savedViews, setSavedViews] = useState<ContactSavedView[]>([]);
  const [viewsPanelOpen, setViewsPanelOpen] = useState(false);
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [saveViewName, setSaveViewName] = useState('');
  const [saveViewDefault, setSaveViewDefault] = useState(false);
  const [savingView, setSavingView] = useState(false);
  const [filtersDrawerOpen, setFiltersDrawerOpen] = useState(false);
  const [bulkStage, setBulkStage] = useState('');
  const dncFilter = dncFilterUrl;
  const [team, setTeam] = useState<TeamUser[]>([]);
  const [bulkCitiesOpen, setBulkCitiesOpen] = useState(false);
  // A5 — barre de sélection : périmètre « page » (ids cochés) ou « filtré »
  // (aperçu serveur), confirmation obligatoire, annulation du lot filtré.
  const [bulkAssignOpen, setBulkAssignOpen] = useState(false);
  const [lotOpen, setLotOpen] = useState(false);
  const [filterSelectionScope, setFilterSelectionScope] = useState<BulkSelectionScope>('page');
  const [filterSelectionPreview, setFilterSelectionPreview] = useState<BulkAssignFilterPreview | null>(null);
  const [filterSelectionPreviewing, setFilterSelectionPreviewing] = useState(false);
  const [filterSelectionPreviewError, setFilterSelectionPreviewError] = useState<string | null>(null);
  const [lastBulkBatch, setLastBulkBatch] = useState<(BulkSelectionApplied & { appliedAt: number }) | null>(null);
  const [bulkUndoBusy, setBulkUndoBusy] = useState(false);
  const [bulkUndoError, setBulkUndoError] = useState<string | null>(null);
  const [bulkUndoNow, setBulkUndoNow] = useState(() => Date.now());
  // Effectifs par ville, alimentés par les aperçus : le sélecteur de villes
  // affiche le nombre quand il est connu et refuse une ville vide.
  const [cityCounts, setCityCounts] = useState<Record<string, number>>({});
  // Contrat de métriques unique : le chiffre « portefeuille » vient du serveur.
  // Plus de sonde `?limit=1` qui recalculait le même total avec d'autres règles.
  const [metrics, setMetrics] = useState<ContactMetrics | null>(null);
  const { ratios, setRatios, persist: persistRatios } = useColumnRatios();
  const [tableWrap, setTableWrap] = useState<HTMLDivElement | null>(null);
  const [tableWidth, setTableWidth] = useState(0);

  // Largeur réelle de la carte : c'est elle qui décide de la répartition, pas
  // le viewport (la sidebar et les paddings changent selon les écrans).
  useEffect(() => {
    if (!tableWrap) return;
    const observer = new ResizeObserver((entries) => {
      const width = Math.floor(entries[0]?.contentRect.width ?? 0);
      setTableWidth((previous) => (Math.abs(previous - width) > 0.5 ? width : previous));
    });
    observer.observe(tableWrap);
    return () => observer.disconnect();
  }, [tableWrap]);

  const effectiveWidth = tableWidth || 1100;
  const prospectWidth = prospectWidthFor(effectiveWidth);
  const visibleFluidColumns = useMemo<FluidColumn[]>(
    () => (isAdmin ? [...FLUID_COLUMNS] : FLUID_COLUMNS.filter((key) => key !== 'assignedTo')),
    [isAdmin],
  );
  const fluidWidths = useMemo(
    () => computeWidths(
      Math.max(0, effectiveWidth - prospectWidth - ACTIONS_WIDTH),
      visibleFluidColumns.map((key) => ({ key, ratio: ratios[key], min: MIN_COL_WIDTHS[key] })),
    ),
    [effectiveWidth, prospectWidth, ratios, visibleFluidColumns],
  );
  const widths: Record<string, number> = {
    businessName: prospectWidth,
    actions: ACTIONS_WIDTH,
    ...fluidWidths,
  };

  // Un compte désactivé ne peut plus recevoir de prospects : on ne le propose
  // jamais comme destinataire. C'est une règle de sûreté, pas du cosmétique.
  // `team` reste la roster COMPLÈTE ; c'est cette vue, au moment du choix,
  // qui s'en sépare. Le filtre vit dans `assignableReps()` — pas ici.
  const activeTeam = useMemo(() => assignableReps(team), [team]);
  const disabledTeamCount = team.length - activeTeam.length;

  // Le serveur accepte comme cible un AGENT ou un MANAGER actif (jamais un
  // admin, jamais un compte désactivé). Le sélecteur applique la même règle que
  // la page d'attribution via `attributionTargets()` (source unique côté client).
  const assignableAgents = useMemo(() => attributionTargets(team), [team]);

  // Traduction des filtres VISIBLES vers le vocabulaire fermé de l'API
  // d'affectation par filtres. Les critères non repris sont nommés à l'écran.
  const attributionScope = useMemo(
    () => contactsAttributionFilters({
      assigneeFilter,
      cityFilter,
      activityFilter,
      hasSiteFilter,
      reachFilter,
      search,
      stageFilter,
      languageFilter,
      countryFilter,
      dncFilter,
      archivedFilter,
      calledFilter,
      hasReviewsFilter,
      minReviews,
      minRating,
      dueTodayFilter,
      hiddenView,
      currentUserId: user.id,
    }),
    [
      assigneeFilter, cityFilter, activityFilter, hasSiteFilter, reachFilter, search,
      stageFilter, languageFilter, countryFilter, dncFilter, archivedFilter, calledFilter,
      hasReviewsFilter, minReviews, minRating, dueTodayFilter, hiddenView, user.id,
    ],
  );
  const attributionFilters = attributionScope.filters;
  const attributionFilterKey = useMemo(
    () => JSON.stringify(attributionFilters),
    [attributionFilters],
  );

  /**
   * Nom d'agent pour la colonne « Agent assigné ».
   *
   * La liste des prospects ne renvoie que `assignedTo` (id). Le roster `team`
   * est déjà chargé pour les filtres et l'affectation : on le réutilise au
   * lieu d'ajouter un appel réseau par ligne. Un compte supprimé ou hors
   * roster reste lisible (« Compte #id »), jamais un id brut.
   */
  const teamNameById = useMemo(
    () => new Map(team.map((member) => [member.id, repLabel(member)])),
    [team],
  );

  const handlePreviewParVille = useCallback((parVille: BulkAssignPreview['parVille']) => {
    if (!parVille?.length) return;
    setCityCounts(prev => {
      const next = { ...prev };
      parVille.forEach(c => { next[c.ville] = c.nombre; });
      return next;
    });
  }, []);

  const loadHiddenPreferences = useCallback(async () => {
    try {
      const res = await api.contacts.hidden();
      setHiddenIds(new Set(res.contactIds ?? []));
      setHiddenCount(Number(res.total ?? 0));
    } catch {
      // Une préférence illisible ne doit pas vider la liste : on laisse
      // simplement l'état précédent.
    }
  }, []);

  const loadSavedViews = useCallback(async (): Promise<ContactSavedView[]> => {
    try {
      const res = await api.contacts.savedViews();
      const views = res.views ?? [];
      setSavedViews(views);
      return views;
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    loadContacts();
  }, [page, stageFilter, activityFilter, minRating, hasSiteFilter, cityFilter, countryFilter, reachFilter, hasReviewsFilter, minReviews, languageFilter, dncFilter, calledFilter, archivedFilter, assigneeFilter, sortField, sortDir, dueTodayFilter, hiddenView]);

  // Le paramètre neutralisé plus haut est aussi retiré de la barre d'adresse :
  // le laisser affiché laisserait croire qu'un filtre de portefeuille est actif
  // alors que l'écran n'en propose aucun. `replace: true` (voir `patch`) évite
  // d'empiler une entrée d'historique pour un paramètre que l'utilisateur
  // n'a jamais posé.
  useEffect(() => {
    if (isAdmin || !searchParams.has('assignedTo')) return;
    patch({ assignedTo: null });
  }, [isAdmin, searchParams, patch]);

  useEffect(() => {
    api.contacts.activities().then(setActivities).catch(() => {});
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    // GET /auth/users renvoie un tableau nu, comptes désactivés compris.
    api.auth.users()
      .then((res) => setTeam(Array.isArray(res) ? res : []))
      .catch(() => setTeam([]));
  }, [isAdmin]);

  useEffect(() => {
    api.contacts.cities().then(setCities).catch(() => {});
  }, []);

  // Préférences et vues vivent AU SERVEUR (Lot 3). Le localStorage ne porte
  // plus le masquage : il ne survivrait ni au poste ni au téléphone.
  useEffect(() => {
    void loadHiddenPreferences();
    void loadSavedViews().then((views) => {
      const defaultView = views.find((view) => view.isDefault);
      // Une vue par défaut ne s'applique QUE sur une URL vierge : un lien
      // partagé ou un retour arrière doit garder ses propres filtres.
      if (defaultView && searchParams.toString() === '') {
        setSearchParams(new URLSearchParams(defaultView.filters), { replace: true });
      }
    });
    // Volontairement au montage uniquement : rejouer à chaque rendu écraserait
    // les filtres que l'utilisateur vient de choisir.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadContacts = async () => {
    setLoading(true);
    setListError(null);
    try {
      // « Aujourd'hui » est filtré PAR LE SERVEUR (`dueTodayCondition`) :
      // étapes terminales et affaires closes en sont déjà exclues. L'écran
      // n'applique donc plus de filtre de défense et peut paginer directement
      // sur la réponse — le total et les pages restent ceux du serveur, même
      // au-delà de 500 lignes.
      const PAGE_SIZE = 100;
      const params: Record<string, string> = {
        page: String(page),
        limit: String(PAGE_SIZE),
      };
      if (stageFilter !== 'all') params.stage = stageFilter;
      if (activityFilter !== 'all') params.activity = activityFilter;
      if (minRating) params.minRating = minRating;
      if (hasSiteFilter !== 'all') params.hasSite = hasSiteFilter;
      if (cityFilter !== 'all') params.city = cityFilter;
    if (countryFilter !== 'all') params.country = countryFilter;
      if (countryFilter !== 'all') params.country = countryFilter;
      if (languageFilter !== 'all') params.language = languageFilter;
      params.dnc = dncFilter;
      params.archived = archivedFilter;
      // « À appeler aujourd'hui » est le défaut de l'écran ; la vue
      // « masqués » le neutralise pour montrer TOUS les prospects masqués.
      if (dueTodayFilter === 'today') params.dueToday = 'true';
      if (hiddenView) params.hidden = 'only';
      if (calledFilter === 'never') params.excludeCalled = 'true';
      else if (calledFilter === 'already') params.called = 'only';
      if (assigneeFilter !== 'all') params.assignedTo = assigneeFilter;
      // MP-2 — « Mes prospects » est TOUJOURS le portefeuille personnel du
      // manager. Le serveur applique déjà cette portée ; le paramètre explicite
      // rend le contrat lisible dans l'URL réseau et évite toute dérive future.
      if (isManagerRole) params.assignedTo = 'me';
      if (reachFilter !== 'all') params.reach = reachFilter;
      if (hasReviewsFilter !== 'all') params.hasReviews = hasReviewsFilter;
      if (minReviews) params.minReviews = minReviews;
      if (search) params.search = search;
      params.sortBy = sortField;
      params.sortDir = sortDir;
      // Les deux requêtes partent ensemble : la liste filtrée et le contrat de
      // métriques. Une erreur du contrat ne doit pas vider la liste.
      const [result, contract] = await Promise.all([
        api.contacts.list(params),
        api.metrics.contacts().catch(() => null),
      ]);
      // Le serveur a déjà appliqué « Aujourd'hui » : compteur et liste parlent
      // de la même population, sans fenêtre locale à 500 lignes.
      setContacts(result.contacts);
      setTotal(result.total);
      if (contract) setMetrics(contract);
    } catch (err) {
      // Ne JAMAIS laisser la liste vide parler à la place de l'erreur :
      // le bandeau reste affiché et « Réessayer » relance la requête.
      console.error(err);
      setListError(listLoadErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSearch = () => { setPage(1); loadContacts(); };

  const applyPreset = (id: string) => {
    const p = PRESETS.find((x) => x.id === id);
    // A preset replaces the whole view. It used to leave stage/activity/language
    // untouched, so a stale filter produced an empty table with no explanation.
    // One patch, so every filter moves together.
    patch(activePreset === id
      ? {
          preset: null, page: null,
          hasSite: null, reach: defaultReach === 'all' ? null : defaultReach,
          minRating: null, city: null, country: null, hasReviews: null, minReviews: null,
          stage: null, activity: null, language: null,
        }
      : {
          preset: id, page: null,
          hasSite: p?.filters.hasSite || null,
          minRating: p?.filters.minRating || null,
          city: p?.filters.city || null,
          country: null,
          hasReviews: p?.filters.hasReviews || null,
          minReviews: p?.filters.minReviews || null,
          reach: p?.filters.reach || null,
          stage: null, activity: null, language: null,
        });
  };

  const handleSort = (field: string) => {
    if (sortField === field) {
      // Un seul patch par clic : deux setSearchParams dans le même tick sous
      // react-router v7 s'écrasent mutuellement et la mise à jour est perdue.
      const nextDir = sortDir === 'asc' ? 'desc' : 'asc';
      patch({ sortDir: nextDir === 'asc' ? 'asc' : null, page: null });
    } else {
      patch({ sortBy: field === 'opportunity' ? null : field, sortDir: 'asc', page: null });
    }
  };

  /**
   * Modèle « frontière » : la colonne choisie et sa voisine de droite se
   * partagent une enveloppe fixe. Agrandir l'une rétrécit l'autre d'autant ;
   * aucune autre colonne ne bouge, et le tableau ne déborde jamais.
   */
  const applyColumnResize = (
    field: string,
    width: number,
    startWidth: number,
    nextStartWidth: number,
    persist: boolean,
  ) => {
    const index = visibleFluidColumns.indexOf(field as FluidColumn);
    if (index < 0) return;
    const next = visibleFluidColumns[index + 1];
    if (!next) return;
    const total = startWidth + nextStartWidth;
    if (total <= 0) return;
    const minField = MIN_COL_WIDTHS[field as FluidColumn] ?? 60;
    const minNext = MIN_COL_WIDTHS[next] ?? 60;
    // La largeur demandée est bornée par les deux minimums ; la voisine prend
    // exactement le reste, donc le total de la paire reste constant.
    const fieldWidth = Math.max(minField, Math.min(width, total - minNext));
    const nextWidth = total - fieldWidth;
    // Les ratios par défaut ne sont pas des pixels (120, 220…). Avant de
    // modifier la paire, on rebase TOUTES les colonnes sur leurs largeurs
    // rendues : les unités redeviennent homogènes et les colonnes non touchées
    // gardent exactement leur largeur.
    const rebased: Record<string, number> = {};
    for (const key of visibleFluidColumns) {
      rebased[key] = fluidWidths[key] ?? ratios[key];
    }
    rebased[field] = fieldWidth;
    rebased[next] = nextWidth;
    const updated = rebased as Record<FluidColumn, number>;
    setRatios(updated);
    if (persist) persistRatios(updated);
  };

  const handleColResize = (field: string, w: number, startW: number, nextStartW: number) => {
    applyColumnResize(field, w, startW, nextStartW, false);
  };

  const handleColResizeEnd = (field: string, w: number, startW: number, nextStartW: number) => {
    applyColumnResize(field, w, startW, nextStartW, true);
  };

  const handleColResizeReset = () => {
    const reset = { ...DEFAULT_RATIOS };
    setRatios(reset);
    persistRatios(reset);
  };

  const toggleSelect = (id: number) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === contacts.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(contacts.map(c => c.id)));
    }
  };

  /**
   * Masque / rétablit un prospect POUR MOI, côté serveur.
   *
   * Aucun chiffre ne bouge : la route n'écrit que `contact_preferences` et
   * `audit_log`. La liste est simplement rechargée pour refléter la nouvelle
   * vue ; les métriques restent le contrat `GET /api/metrics/contacts`.
   */
  const toggleHiddenPreference = async (contact: Contact, currentlyHidden: boolean) => {
    try {
      if (currentlyHidden) await api.contacts.unhide(contact.id);
      else await api.contacts.hide(contact.id);
      await loadHiddenPreferences();
      if (drawerContact?.id === contact.id) setDrawerRefresh((value) => value + 1);
      await loadContacts();
      toast(
        currentlyHidden
          ? `« ${contact.businessName} » est de nouveau visible.`
          : `« ${contact.businessName} » est masqué pour vous. Aucun chiffre ne change.`,
        'success',
      );
    } catch (err) {
      toast(
        err instanceof Error ? err.message : 'Impossible de modifier la préférence de masquage',
        'error',
      );
    }
  };

  const handleHideFromRow = (contact: Contact) => {
    const currentlyHidden = hiddenView || hiddenIds.has(contact.id);
    void toggleHiddenPreference(contact, currentlyHidden);
  };

  const openDrawer = (contact: Contact, tab: ProspectDrawerTab = 'overview') => {
    setDrawerContact(contact);
    setDrawerTab(tab);
  };

  const handleBulkStage = async () => {
    if (!bulkStage || selectedIds.size === 0) return;
    try {
      const result = await api.contacts.bulkStage([...selectedIds], bulkStage);
      setSelectedIds(new Set());
      setBulkStage('');
      loadContacts();
      if (result?.skipped?.length) {
        toast(
          `${result.updated ?? 0} prospect(s) déplacé(s), ${result.skipped.length} refusé(s) : étape finale, fiche fusionnée ou anonymisée.`,
          'error',
        );
      }
    } catch (err) {
      loadContacts();
      toast(contactStageErrorMessage(err), 'error');
    }
  };

  // Un aperçu de périmètre filtré ne survit ni à un changement de filtre ni à
  // la disparition de la sélection : le nombre affiché décrirait un autre lot.
  const filterSelectionSeqRef = useRef(0);
  useEffect(() => {
    filterSelectionSeqRef.current++;
    setFilterSelectionPreview(null);
    setFilterSelectionPreviewError(null);
    setFilterSelectionScope('page');
  }, [attributionFilterKey]);

  useEffect(() => {
    if (selectedIds.size > 0) return;
    setFilterSelectionScope('page');
    setFilterSelectionPreview(null);
    setFilterSelectionPreviewError(null);
  }, [selectedIds.size]);

  // Compte à rebours de l'annulation : un seul intervalle, actif uniquement
  // tant qu'un lot annulable est affiché.
  useEffect(() => {
    if (!lastBulkBatch) return;
    setBulkUndoNow(Date.now());
    const timer = window.setInterval(() => setBulkUndoNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [lastBulkBatch]);

  /**
   * Compte le périmètre filtré AVANT de le sélectionner. L'appel est explicite
   * (pas de preview à chaque case cochée) et `matched` est indépendant du
   * destinataire : le nombre annoncé ne dépend pas de l'agent choisi ensuite.
   */
  const runFilterSelectionPreview = async () => {
    if (selectedIds.size === 0) return;
    const seq = ++filterSelectionSeqRef.current;
    setFilterSelectionPreviewing(true);
    setFilterSelectionPreviewError(null);
    try {
      const data = await api.contacts.bulkAssignFilterPreview({
        filters: attributionFilters,
        assignedTo: null,
        reassignWorked: false,
      });
      if (seq !== filterSelectionSeqRef.current) return;
      setFilterSelectionPreview(data);
    } catch (err) {
      if (seq !== filterSelectionSeqRef.current) return;
      setFilterSelectionPreview(null);
      setFilterSelectionPreviewError(bulkSelectionErrorMessage(err));
    } finally {
      if (seq === filterSelectionSeqRef.current) setFilterSelectionPreviewing(false);
    }
  };

  /** Applique le résultat confirmé par le dialogue : sélection, toasts, undo. */
  const handleBulkSelectionApplied = (result: BulkSelectionApplied) => {
    setBulkAssignOpen(false);
    setSelectedIds(new Set());
    setFilterSelectionScope('page');
    setFilterSelectionPreview(null);
    setFilterSelectionPreviewError(null);
    setBulkUndoError(null);
    // Seul le mode filtré produit un lot annulable ; le mode ids n'a pas de
    // batchId et ne doit pas afficher un bouton « Annuler » qui échouerait.
    // Un lot sans changement (changed = 0) n'a rien à annuler non plus.
    setLastBulkBatch(
      result.scope === 'filtered' && result.batchId && result.changed > 0
        ? { ...result, appliedAt: Date.now() }
        : null,
    );
    loadContacts();

    const count = result.changed;
    const noun = `${count.toLocaleString('fr-CH')} prospect${count > 1 ? 's' : ''}`;
    toast(
      result.assignedTo === null
        ? `${noun} retiré${count > 1 ? 's' : ''} du portefeuille`
        : `${noun} attribué${count > 1 ? 's' : ''} à ${result.targetName ?? 'cet agent'}`,
      'success',
    );
  };

  const undoBulkAssignment = async () => {
    const batchId = lastBulkBatch?.batchId;
    if (!batchId) return;
    setBulkUndoBusy(true);
    setBulkUndoError(null);
    try {
      const result = await api.contacts.bulkAssignBatchUndo(batchId);
      toast(
        `${result.restored} prospect(s) restauré(s)`
          + (result.skipped > 0 ? `, ${result.skipped} ignoré(s).` : '.'),
        'success',
      );
      setLastBulkBatch(null);
      loadContacts();
    } catch (err) {
      const message = bulkSelectionErrorMessage(err);
      setBulkUndoError(message);
      toast(message, 'error');
      if (err instanceof ApiError) {
        const conflicted = err.payload !== null && 'conflicts' in err.payload;
        // Lot expiré ou déjà annulé : plus rien à proposer.
        if (err.status === 410 || (err.status === 409 && !conflicted)) setLastBulkBatch(null);
      }
    } finally {
      setBulkUndoBusy(false);
    }
  };

  const bulkUndoRemaining = lastBulkBatch
    ? Math.max(0, lastBulkBatch.appliedAt + BULK_UNDO_WINDOW_MS - bulkUndoNow)
    : 0;
  const bulkUndoOpen = lastBulkBatch !== null && bulkUndoRemaining > 0;

  const handleBulkArchive = async () => {
    if (selectedIds.size === 0) return;
    setConfirmBulkArchive(true);
  };

  const doBulkArchive = async () => {
    try {
      const res = await api.contacts.bulkArchive([...selectedIds]);
      setSelectedIds(new Set());
      loadContacts();
      toast(`${res?.archived ?? selectedIds.size} prospect(s) archivé(s)`, 'success');
    } catch (err) { toast('Erreur lors de l\'archivage', 'error'); throw err; }
  };

  const handleExport = async () => {
    const params: Record<string, string> = {};
    // An explicit selection overrides the filters: exporting must not silently
    // widen to every filtered row.
    if (selectedIds.size > 0) {
      params.ids = Array.from(selectedIds).join(',');
      toast(`Export de la sélection (${selectedIds.size})`, 'success');
    }
    if (search) params.search = search;
    if (stageFilter !== 'all') params.stage = stageFilter;
    if (activityFilter !== 'all') params.activity = activityFilter;
    if (minRating) params.minRating = minRating;
    if (hasSiteFilter !== 'all') params.hasSite = hasSiteFilter;
    if (cityFilter !== 'all') params.city = cityFilter;
    if (countryFilter !== 'all') params.country = countryFilter;
    if (languageFilter !== 'all') params.language = languageFilter;
    params.dnc = dncFilter;
    params.archived = archivedFilter;
    // « À appeler aujourd'hui » est la vue par DÉFAUT de l'écran : sans ce
    // paramètre, l'export sortait tout le portefeuille alors que la table
    // n'affichait que la journée. C'est la fidélité de l'export, pas un filtre
    // en plus.
    if (dueTodayFilter === 'today') params.dueToday = 'true';
    if (calledFilter === 'never') params.excludeCalled = 'true';
    else if (calledFilter === 'already') params.called = 'only';
    if (assigneeFilter !== 'all') params.assignedTo = assigneeFilter;
    if (reachFilter !== 'all') params.reach = reachFilter;
    if (hasReviewsFilter !== 'all') params.hasReviews = hasReviewsFilter;
    if (minReviews) params.minReviews = minReviews;
    try {
      const res = await api.contacts.exportCsv(params);
      // `exportCsv` rend la Response brute : un 4xx n'est PAS un fichier. Sans
      // ce contrôle, un refus serveur (export > 10 000 lignes, 403, 500) était
      // enregistré sous le nom « prospects_export_….csv » avec du JSON dedans —
      // un fichier qui prétend être le portefeuille et ne l'est pas.
      if (!res.ok) {
        let message = `Export impossible (HTTP ${res.status})`;
        try {
          const body = await res.json();
          message = body?.message || body?.error || message;
        } catch { /* réponse non JSON : on garde le message générique */ }
        toast(message, 'error');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `prospects_export_${Date.now()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error(err);
      toast('Export impossible : le serveur n’a pas répondu.', 'error');
    }
  };

  const handleSaved = () => {
    const wasEditing = Boolean(editingContact);
    setShowForm(false);
    setEditingContact(null);
    if (drawerContact) setDrawerRefresh((value) => value + 1);
    loadContacts();
    toast(wasEditing ? 'Prospect modifié' : 'Prospect ajouté', 'success');
  };

  const handleEdit = (contact: Contact) => {
    setEditingContact(contact);
    setShowForm(true);
  };

  const handleArchive = async (id: number) => {
    setArchiveTarget(id);
  };

  const doArchive = async () => {
    if (!archiveTarget) return;
    try {
      await api.contacts.archive(archiveTarget);
      loadContacts();
      toast('Prospect archivé', 'success');
    } catch (err) {
      toast('Erreur lors de l\'archivage', 'error');
      throw err;
    }
  };

  const handleRestore = async (id: number) => {
    try {
      await api.contacts.restore(id);
      loadContacts();
      toast('Prospect restauré', 'success');
    } catch (err) {
      toast('Erreur lors de la restauration', 'error');
    }
  };

  // Le serveur a déjà retiré les prospects masqués de la requête par défaut :
  // la liste reçue EST la vue. Aucun filtre local, donc aucun risque de
  // contredire le compteur renvoyé par l'API.
  const visibleContacts = contacts;
  // La sélection survit à la pagination : le libellé doit donc distinguer les
  // fiches cochées SUR cette page de celles conservées depuis une autre page.
  const selectedOnPage = visibleContacts.reduce(
    (count, contact) => (selectedIds.has(contact.id) ? count + 1 : count),
    0,
  );
  // « error » passe AVANT « empty » : un échec de chargement ne s'affiche
  // jamais comme un portefeuille vide (voir `prospectsListState`).
  const listState = prospectsListState(loading, visibleContacts.length, listError);
  const totalPages = Math.ceil(total / 100);

  /**
   * Compteur du tiroir : uniquement les filtres qui y vivent. La recherche,
   * la vue et l'étape restent visibles (trois contrôles maximum) et ne sont
   * donc pas comptées ici. `reach` est compté seulement s'il s'écarte du
   * défaut de la vue : « À appeler » promet déjà les prospects joignables.
   */
  const reachIsViewDefault = reachFilter === defaultReach;
  const drawerFilterCount = [
    Boolean(activePreset),
    cityFilter !== 'all',
    activityFilter !== 'all',
    hasSiteFilter !== 'all',
    languageFilter !== 'all',
    countryFilter !== 'all',
    hasReviewsFilter !== 'all' || minReviews !== '',
    minRating !== '',
    calledFilter !== 'all',
    dncFilter !== 'exclude',
    archivedFilter !== 'exclude',
    isAdmin && assigneeFilter !== 'all',
    hiddenView,
    !reachIsViewDefault,
  ].filter(Boolean).length;

  /* --- Vues enregistrées (serveur, par utilisateur) ------------------ */

  /**
   * La vue est un MACRO-filtre, pas une simple étiquette :
   *   • « À appeler » → relances dues ou jamais appelés + téléphone présent ;
   *   • « Tous »       → tout le portefeuille visible, sans filtre téléphone.
   * Les liens entrants (`?dueToday=today`, `?dueToday=all`) restent la source
   * de vérité au chargement : cette fonction ne s'exécute qu'au clic.
   */
  const setDueTodayView = useCallback((value: string) => {
    setSearchParams(prev => {
      const hidden = prev.get('hidden') === 'only';
      const current = prev.get('dueToday') ?? 'today';
      if (!hidden && current === value) return prev;
      const next = new URLSearchParams(prev);
      next.delete('hidden');
      if (value === 'today') {
        next.delete('dueToday');
        next.set('reach', 'true');
      } else {
        next.set('dueToday', 'all');
        next.set('reach', 'all');
      }
      next.delete('page');
      next.delete('preset');
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const openHiddenView = () => {
    // Vue « masqués » : on repart de zéro pour que TOUS les prospects masqués
    // soient visibles, sans qu'un filtre oublié en cache la moitié.
    setSearchParams(new URLSearchParams({ hidden: 'only' }), { replace: true });
  };

  const leaveHiddenView = () => {
    setSearchParams(new URLSearchParams(), { replace: true });
  };

  const applySavedView = (view: ContactSavedView) => {
    const next = new URLSearchParams(view.filters);
    next.delete('page');
    next.delete('hidden');
    setSearchParams(next, { replace: true });
    setViewsPanelOpen(false);
  };

  /** Filtres actuels, prêts à être stockés côté serveur. */
  const currentFilters = (): Record<string, string> => {
    const next = new URLSearchParams(searchParams);
    next.delete('page');
    // Le masquage est une vue personnelle temporaire, pas un filtre de vue
    // enregistrée : une vue « mes rendez-vous » ne doit pas masquer les autres.
    next.delete('hidden');
    return Object.fromEntries(next.entries());
  };

  const saveCurrentView = async () => {
    const name = saveViewName.trim();
    if (!name || savingView) return;
    setSavingView(true);
    try {
      await api.contacts.createSavedView({
        name,
        filters: currentFilters(),
        isDefault: saveViewDefault,
      });
      await loadSavedViews();
      setSaveViewName('');
      setSaveViewDefault(false);
      setSaveViewOpen(false);
      setViewsPanelOpen(false);
      toast(`Vue « ${name} » enregistrée`, 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Impossible d’enregistrer la vue', 'error');
    } finally {
      setSavingView(false);
    }
  };

  const makeViewDefault = async (view: ContactSavedView) => {
    try {
      await api.contacts.updateSavedView(view.id, { isDefault: !view.isDefault });
      await loadSavedViews();
      toast(view.isDefault ? 'Vue par défaut retirée' : `« ${view.name} » sera ouverte par défaut`, 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Impossible de modifier la vue', 'error');
    }
  };

  const deleteSavedView = async (view: ContactSavedView) => {
    try {
      await api.contacts.deleteSavedView(view.id);
      await loadSavedViews();
      toast(`Vue « ${view.name} » supprimée`, 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Impossible de supprimer la vue', 'error');
    }
  };

  // Un filtre est-il réellement en train de restreindre la liste ? La question
  // décide entre deux messages très différents : « vous n'avez rien » (le
  // portefeuille est vide) et « cette combinaison ne rend rien » (les filtres
  // sont la cause). Les_compare est plus sûr qu'un simple `total === 0`, qui
  // confond les deux.
  const hasActiveFilter = Boolean(
    search || activePreset
    || stageFilter !== 'all' || activityFilter !== 'all' || hasSiteFilter !== 'all'
    || cityFilter !== 'all' || countryFilter !== 'all' || languageFilter !== 'all' || calledFilter !== 'all'
    || archivedFilter !== 'exclude' || dncFilter !== 'exclude'
    || hasReviewsFilter !== 'all' || minRating !== '' || minReviews !== ''
    || !reachIsViewDefault
    || dueTodayFilter === 'today' || hiddenView
    || (isAdmin && assigneeFilter !== 'all'),
  );

  /**
   * Deux vides, deux messages — et il faut les distinguer pour de vrai.
   *
   * `metrics.totals.portfolio` est la taille du portefeuille canonique (actif,
   * non DNC, téléphone présent), sans filtre d'écran. Quand la liste rendue est
   * vide :
   * - `0`  → le rep n'a effectivement rien reçu. C'est un cas de départ normal,
   *          qui se règle auprès de l'administrateur, pas dans les filtres ;
   * - `> 0` → il a des prospects, ce sont les filtres qui les cachent. Proposer
   *          « retirez les filtres » a alors un sens.
   *
   * Si le contrat n'a pas répondu (ou a échoué), on retombe sur la présence
   * d'un filtre actif : c'est une approximation, mais elle ne peut pas annoncer
   * « vous n'avez rien » à quelqu'un qui a quelque chose.
   */
  const portfolioSize = metrics?.totals.portfolio ?? null;
  const emptyBecauseFiltered = portfolioSize === null ? hasActiveFilter : portfolioSize > 0;

  const resetAllFilters = useCallback(() => {
    // « Retirer tous les filtres » doit réellement montrer le portefeuille.
    // Revenir à une URL vide réactiverait le défaut « à appeler aujourd'hui »,
    // donc le même vide — le bouton mentirait sur ce qu'il fait.
    setSearchParams(new URLSearchParams({ dueToday: 'all' }), { replace: true });
  }, [setSearchParams]);

  /**
   * Réinitialise les filtres du tiroir sans toucher aux trois contrôles
   * visibles (recherche, vue, étape). La vue reste la promesse de l'écran :
   * on ne la fait pas basculer sur « Tous » à la place de l'utilisateur.
   */
  const resetDrawerFilters = useCallback(() => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      for (const key of [
        'preset', 'city', 'activity', 'hasSite', 'language', 'country',
        'hasReviews', 'minReviews', 'minRating', 'called', 'dnc', 'archived',
        'assignedTo', 'sortBy', 'sortDir', 'page',
      ]) {
        next.delete(key);
      }
      next.set('reach', defaultReach);
      return next;
    }, { replace: true });
  }, [setSearchParams, defaultReach]);

  // Vue ÉQUIPE du manager : un écran séparé, volontairement dépourvu de
  // filtres d'écriture, de sélection et d'actions. Le retour à « Mes
  // prospects » conserve l'onglet et les filtres dans l'URL.
  if (isManagerRole && tab === 'equipe') {
    return (
      <div className="space-y-4">
        <PageHeader
          title="Prospects"
          subtitle="Vue équipe — lecture seule : les portefeuilles de vos commerciaux, sans édition ni attribution."
        />
        <ScreenTabs
          idPrefix="contacts"
          ariaLabel="Périmètre des prospects"
          tabs={CONTACTS_TAB_ITEMS}
          value={tab}
          onChange={selectTab}
        />
        <ManagerTeamProspects />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Prospects"
        subtitle={
          <>
            {/* Chiffre de référence = contrat de métriques, pas le total de la
                page filtrée. Les deux sont affichés quand ils diffèrent, pour
                qu'un filtre ne fasse jamais passer le portefeuille pour plus
                petit qu'il n'est. */}
            {(metrics?.totals.portfolio ?? total).toLocaleString('fr-CH')} prospect
            {(metrics?.totals.portfolio ?? total) > 1 ? 's' : ''}
            {/* Le périmètre est écrit à côté du chiffre : sans lui, « 15
                prospects » se lit comme les 15 premiers d'une liste de 28 000.
                C'est exactement la promesse que l'écran ne peut plus tenir.
                La formulation dépend du rôle et n'existe qu'ici, dans
                `scopeSuffix`, pour que les deux écrans ne divergent pas. */}
            {scopeSuffix(isAdmin)}
            {metrics && total !== metrics.totals.portfolio && (
              <span> · {total.toLocaleString('fr-CH')} dans la vue filtrée</span>
            )}
          </>
        }
        actions={
          isAdmin ? (
            <>
              <Button asChild variant="outline">
                <Link to="/import">
                  <Upload className="h-4 w-4 mr-1" aria-hidden="true" /> Importer
                </Link>
              </Button>
              <Button onClick={() => { setEditingContact(null); setShowForm(true); }}>
                <Plus className="h-4 w-4 mr-1" aria-hidden="true" /> Nouveau prospect
              </Button>
            </>
          ) : (
            <>
              <Button asChild>
                <Link to="/phoning">
                  <Phone className="h-4 w-4 mr-1" aria-hidden="true" /> Appeler
                </Link>
              </Button>
              <Button
                variant="outline"
                onClick={() => { setEditingContact(null); setShowForm(true); }}
              >
                <Plus className="h-4 w-4 mr-1" aria-hidden="true" /> Nouveau prospect
              </Button>
            </>
          )
        }
      />

      {/* MP-2 — deux périmètres pour le manager. L'onglet est un deep link
          (`?tab=equipe`) : F5, Retour et partage conservent la vue. */}
      {isManagerRole && (
        <ScreenTabs
          idPrefix="contacts"
          ariaLabel="Périmètre des prospects"
          tabs={CONTACTS_TAB_ITEMS}
          value={tab}
          onChange={selectTab}
        />
      )}

      {/* Barre de contrôle : trois filtres visibles maximum (recherche, vue, étape). */}
      <div className="flex flex-col gap-2" data-tour="contacts-toolbar">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 basis-full sm:basis-auto sm:min-w-[220px]">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              placeholder="Rechercher un prospect, une ville…"
              aria-label="Rechercher un prospect"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
              className="pl-9"
            />
          </div>

          <span className="inline-flex" data-tour="contacts-due-today">
          <Segmented
            ariaLabel="Vue des prospects"
            value={hiddenView ? 'all' : dueTodayFilter}
            onChange={setDueTodayView}
            options={[
              {
                value: 'today',
                label: 'À appeler',
                title: 'Rappels dus ou jamais appelés, avec téléphone',
                tour: 'contacts-view-today',
              },
              {
                value: 'all',
                label: 'Tous',
                title: 'Tout le portefeuille visible, sans filtre de relance',
                tour: 'contacts-view-all',
              },
            ]}
          />
          </span>

          <Select
            id="f-stage"
            className="w-auto min-w-[10rem]"
            aria-label="Filtrer par étape"
            value={stageFilter}
            onChange={(e) => patch({ preset: null, stage: e.target.value, page: null })}
          >
            <option value="all">Toutes les étapes</option>
            {Object.entries(STAGES).map(([key, s]) => (
              <option key={key} value={key}>{s.label}</option>
            ))}
          </Select>

          <Button
            variant={filtersDrawerOpen || drawerFilterCount > 0 ? 'default' : 'outline'}
            onClick={() => setFiltersDrawerOpen(true)}
            aria-haspopup="dialog"
            aria-expanded={filtersDrawerOpen}
          >
            <SlidersHorizontal className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Filtres
            {drawerFilterCount > 0 && (
              <Badge
                variant="secondary"
                className="ml-2"
                aria-label={`${drawerFilterCount} filtre${drawerFilterCount > 1 ? 's' : ''} actif${drawerFilterCount > 1 ? 's' : ''}`}
              >
                {drawerFilterCount}
              </Badge>
            )}
          </Button>

          {/* Vues enregistrées : stockées côté serveur, donc identiques sur
              chaque poste et chaque navigateur. */}
          <div className="relative">
            <Button
              size="sm"
              variant={viewsPanelOpen ? 'default' : 'outline'}
              onClick={() => setViewsPanelOpen((open) => !open)}
              aria-expanded={viewsPanelOpen}
              aria-haspopup="dialog"
            >
              <Bookmark className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
              Vues{savedViews.length > 0 ? ` (${savedViews.length})` : ''}
            </Button>
            {viewsPanelOpen && (
              <div
                role="dialog"
                aria-label="Vues enregistrées"
                className="absolute left-0 top-12 z-30 w-[min(20rem,calc(100vw-2rem))] rounded-md border border-border bg-card p-2 shadow-card-hover"
              >
                {savedViews.length === 0 ? (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground">Aucune vue enregistrée pour le moment.</p>
                ) : (
                  <ul className="space-y-0.5">
                    {savedViews.map((view) => (
                      <li key={view.id} className="flex items-center gap-1 rounded-md hover:bg-muted/50">
                        <button
                          type="button"
                          onClick={() => applySavedView(view)}
                          className="min-h-11 min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-sm"
                          title={`Appliquer « ${view.name} »`}
                        >
                          {view.name}
                          {view.isDefault && <Badge variant="secondary" className="ml-1.5">défaut</Badge>}
                        </button>
                        <button
                          type="button"
                          onClick={() => void makeViewDefault(view)}
                          aria-label={view.isDefault ? `Retirer « ${view.name} » comme vue par défaut` : `Définir « ${view.name} » comme vue par défaut`}
                          title={view.isDefault ? 'Retirer la vue par défaut' : 'Ouvrir cette vue par défaut'}
                          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md hover:bg-accent"
                        >
                          <Star className={`h-3.5 w-3.5 ${view.isDefault ? 'text-warning' : 'text-muted-foreground'}`} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void deleteSavedView(view)}
                          aria-label={`Supprimer la vue « ${view.name} »`}
                          title="Supprimer la vue"
                          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mt-2 border-t pt-2">
                  {saveViewOpen ? (
                    <div className="space-y-2 px-1">
                      <Input
                        autoFocus
                        value={saveViewName}
                        onChange={(e) => setSaveViewName(e.target.value)}
                        placeholder="Nom de la vue (ex. À rappeler demain)"
                        maxLength={60}
                        onKeyDown={(e) => { if (e.key === 'Enter') void saveCurrentView(); }}
                      />
                      <label className="flex items-center gap-2 text-xs text-muted-foreground">
                        <input type="checkbox" checked={saveViewDefault} onChange={(e) => setSaveViewDefault(e.target.checked)} />
                        Ouvrir cette vue par défaut
                      </label>
                      <div className="flex justify-end gap-2">
                        <Button type="button" size="sm" variant="ghost" onClick={() => setSaveViewOpen(false)}>Annuler</Button>
                        <Button type="button" size="sm" onClick={() => void saveCurrentView()} loading={savingView} disabled={!saveViewName.trim()}>
                          <Save className="h-3.5 w-3.5 mr-1" aria-hidden="true" /> {savingView ? 'Enregistrement…' : 'Enregistrer'}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="w-full"
                      onClick={() => setSaveViewOpen(true)}
                    >
                      <Save className="h-3.5 w-3.5 mr-1" aria-hidden="true" /> Enregistrer la vue actuelle
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {hiddenView && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 rounded-md border border-primary/40 bg-primary/5 px-3 py-2 text-sm"
          >
            <EyeOff className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="font-medium">Vue « prospects masqués »</span>
            <span className="text-muted-foreground">Ces prospects ne sont visibles que par vous.</span>
            <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={leaveHiddenView}>
              <X className="mr-1 h-4 w-4" aria-hidden="true" /> Quitter
            </Button>
          </div>
        )}
      </div>

      <ContactsFiltersDrawer
        open={filtersDrawerOpen}
        onClose={() => setFiltersDrawerOpen(false)}
        activeCount={drawerFilterCount}
        onReset={resetDrawerFilters}
        resultCount={listError || loading ? null : total}
      >
        <FiltersSection
          title="Vues rapides"
          description="Des combinaisons prêtes à filtrer le portefeuille."
        >
          <div className="flex flex-wrap gap-2">
            {PRESETS.map((preset) => (
              <FiltersPresetButton
                key={preset.id}
                active={activePreset === preset.id}
                label={preset.label}
                hint={preset.hint}
                icon={<preset.icon className="h-3.5 w-3.5" aria-hidden="true" />}
                onClick={() => applyPreset(preset.id)}
              />
            ))}
          </div>
          {activePreset && (
            <p className="text-xs text-muted-foreground">
              {PRESETS.find((preset) => preset.id === activePreset)?.hint}
            </p>
          )}
        </FiltersSection>

        <FiltersSection title="Joignabilité">
          <FiltersField label="Téléphone" htmlFor="f-reach">
            <Select
              id="f-reach"
              value={reachFilter}
              onChange={(e) => patchReach(e.target.value as 'all' | 'true' | 'false')}
            >
              <option value="all">Tous les prospects</option>
              <option value="true">Avec téléphone</option>
              <option value="false">Sans téléphone</option>
            </Select>
          </FiltersField>
        </FiltersSection>

        {isAdmin && (
          <FiltersSection title="Portefeuille">
            <FiltersField label="Propriétaire" htmlFor="f-assignee">
              <Select
                id="f-assignee"
                value={assigneeFilter}
                onChange={(e) => patch({ preset: null, assignedTo: e.target.value, page: null })}
              >
                <option value="all">Tous les portefeuilles</option>
                <option value={SHARED_QUEUE_FILTER_VALUE}>{SHARED_QUEUE_LABEL} (sans propriétaire)</option>
                {/* Un rep désactivé garde son historique : il reste filtrable, mais
                    le mot « désactivé » est écrit — pas de brut dans l'interface.
                    `repLabel()` est la source unique de cette formulation. */}
                {team.map((member) => (
                  <option key={member.id} value={String(member.id)}>
                    {repLabel(member)}
                  </option>
                ))}
              </Select>
            </FiltersField>
          </FiltersSection>
        )}

        <FiltersSection title="Prospect">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FiltersField label="Ville" htmlFor="f-city">
              <Select
                id="f-city"
                value={cityFilter}
                onChange={(e) => patch({ preset: null, city: e.target.value, page: null })}
              >
                <option value="all">Toutes les villes</option>
                <option value="__empty__">Sans ville</option>
                {cities.map((city) => <option key={city} value={city}>{city}</option>)}
              </Select>
            </FiltersField>
            <FiltersField label="Activité" htmlFor="f-activity">
              <Select
                id="f-activity"
                value={activityFilter}
                onChange={(e) => patch({ preset: null, activity: e.target.value, page: null })}
              >
                <option value="all">Toutes les activités</option>
                {activities.map((activity) => <option key={activity} value={activity}>{activity}</option>)}
              </Select>
            </FiltersField>
            <FiltersField label="Site internet" htmlFor="f-site">
              <Select
                id="f-site"
                value={hasSiteFilter}
                onChange={(e) => patch({ preset: null, hasSite: e.target.value, page: null })}
              >
                <option value="all">Tous les sites</option>
                <option value="pas_de_site">Pas de site</option>
                <option value="site_fonctionnel">Site fonctionnel</option>
                <option value="site_vetuste">Site vétuste</option>
              </Select>
            </FiltersField>
            <FiltersField label="Langue" htmlFor="f-language">
              <Select
                id="f-language"
                value={languageFilter}
                onChange={(e) => patch({ preset: null, language: e.target.value, page: null })}
              >
                <option value="all">Toutes les langues</option>
                {Object.entries(LANGUAGES).map(([key, language]) => (
                  <option key={key} value={key}>{language.label}</option>
                ))}
                <option value="__empty__">Indéterminée</option>
              </Select>
            </FiltersField>
            <FiltersField label="Pays" htmlFor="f-country">
              <Select
                id="f-country"
                value={countryFilter}
                onChange={(e) => patch({ preset: null, country: e.target.value, page: null })}
              >
                <option value="all">Tous les pays</option>
                <option value="CH">Suisse</option>
                <option value="FR">France</option>
                <option value="DE">Allemagne</option>
              </Select>
            </FiltersField>
          </div>
        </FiltersSection>

        <FiltersSection title="Avis Google">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FiltersField label="Nombre d’avis" htmlFor="f-reviews">
              <Select
                id="f-reviews"
                value={hasReviewsFilter === 'all' ? 'all' : (minReviews || 'true')}
                onChange={(e) => {
                  const value = e.target.value;
                  patch(value === 'all'
                    ? { preset: null, hasReviews: null, minReviews: null, page: null }
                    : { preset: null, hasReviews: 'true', minReviews: value === 'true' ? null : value, page: null });
                }}
              >
                <option value="all">Tous les avis</option>
                <option value="true">Avec avis</option>
                <option value="10">10 avis ou plus</option>
                <option value="50">50 avis ou plus</option>
                <option value="100">100 avis ou plus</option>
              </Select>
            </FiltersField>
            <FiltersField label="Note minimale" htmlFor="f-min-rating">
              <Input
                id="f-min-rating"
                type="number"
                min="0"
                max="5"
                step="0.5"
                placeholder="0"
                value={minRating}
                onChange={(e) => patch({ preset: null, minRating: e.target.value, page: null })}
              />
            </FiltersField>
          </div>
        </FiltersSection>

        <FiltersSection title="Appels">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FiltersField label="Historique d’appel" htmlFor="f-called">
              <Select
                id="f-called"
                value={calledFilter}
                onChange={(e) => patch({ preset: null, called: e.target.value, page: null })}
              >
                <option value="all">Tous les prospects</option>
                <option value="never">Jamais appelés</option>
                <option value="already">Déjà appelés</option>
              </Select>
            </FiltersField>
            <FiltersField
              label={NE_PAS_APPELER}
              htmlFor="f-dnc"
              hint="Ces prospects restent consultables mais sortent des listes d’appel."
            >
              <Select
                id="f-dnc"
                value={dncFilter}
                onChange={(e) => patch({ preset: null, dnc: e.target.value, page: null })}
              >
                <option value="exclude">Prospects appelables</option>
                <option value="only">Ne pas appeler uniquement</option>
                <option value="include">Tous</option>
              </Select>
            </FiltersField>
          </div>
        </FiltersSection>

        <FiltersSection title="Archives">
          <FiltersField label="Prospects archivés" htmlFor="f-archived">
            <Select
              id="f-archived"
              value={archivedFilter}
              onChange={(e) => patch({ preset: null, archived: e.target.value, page: null })}
            >
              <option value="exclude">Hors archives</option>
              <option value="only">Archives uniquement</option>
              <option value="include">Tous</option>
            </Select>
          </FiltersField>
        </FiltersSection>

        <FiltersSection title="Tri">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FiltersField label="Trier par" htmlFor="f-sort">
              <Select
                id="f-sort"
                value={sortField}
                onChange={(e) => {
                  const value = e.target.value;
                  patch({
                    sortBy: value === 'opportunity' ? null : value,
                    sortDir: sortDir === 'asc' ? 'asc' : null,
                    page: null,
                  });
                }}
              >
                <option value="opportunity">Opportunité</option>
                <option value="businessName">Nom du prospect</option>
                <option value="phone">Téléphone</option>
                <option value="city">Ville</option>
                <option value="stage">{ÉTAPE}</option>
                <option value="lastCall">Dernier appel</option>
              </Select>
            </FiltersField>
            <FiltersField
              label="Ordre"
              htmlFor="f-sort-dir"
              hint={sortField === 'opportunity' ? 'Le tri Opportunité est toujours décroissant.' : undefined}
            >
              <Select
                id="f-sort-dir"
                value={sortDir}
                disabled={sortField === 'opportunity'}
                onChange={(e) => patch({ sortDir: e.target.value === 'asc' ? 'asc' : null, page: null })}
              >
                <option value="desc">Décroissant</option>
                <option value="asc">Croissant</option>
              </Select>
            </FiltersField>
          </div>
        </FiltersSection>

        <FiltersSection
          title="Prospects masqués"
          description="Le masquage est une préférence personnelle : il ne change aucun chiffre."
        >
          {hiddenView ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => { leaveHiddenView(); setFiltersDrawerOpen(false); }}
            >
              <Eye className="mr-1 h-4 w-4" aria-hidden="true" /> Quitter la vue des prospects masqués
            </Button>
          ) : hiddenCount > 0 ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => { openHiddenView(); setFiltersDrawerOpen(false); }}
            >
              <EyeOff className="mr-1 h-4 w-4" aria-hidden="true" />
              Afficher mes {hiddenCount.toLocaleString('fr-CH')} prospect{hiddenCount > 1 ? 's' : ''} masqué{hiddenCount > 1 ? 's' : ''}
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">Aucun prospect masqué pour vous.</p>
          )}
        </FiltersSection>
      </ContactsFiltersDrawer>

      {/* Bulk actions bar */}
      <div className="flex flex-wrap gap-3 items-center">
        {selectedIds.size > 0 && (
          <>
            <Badge variant="secondary" data-testid="contacts-selection-count">
              {selectedIds.size === selectedOnPage
                ? `${selectedIds.size} de cette page sélectionné${selectedIds.size > 1 ? 's' : ''}`
                : `${selectedIds.size} sélectionné${selectedIds.size > 1 ? 's' : ''} · ${selectedOnPage} sur cette page`}
            </Badge>

            {/* Deuxième chemin : le périmètre FILTRÉ. Le nombre vient d'un
                aperçu serveur explicite, jamais d'une estimation locale. */}
            {isAdmin && filterSelectionScope === 'page' && (
              <div className="flex flex-wrap items-center gap-2" data-testid="contacts-filter-selection">
                {filterSelectionPreview === null ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void runFilterSelectionPreview()}
                    loading={filterSelectionPreviewing}
                    disabled={filterSelectionPreviewing}
                    title="Compter les résultats correspondant aux filtres actifs, sans écrire"
                  >
                    <Users className="h-3 w-3 mr-1" /> Sélectionner tous les résultats filtrés
                  </Button>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setFilterSelectionScope('filtered')}
                      disabled={filterSelectionPreview.matched === 0 || filterSelectionPreview.overCap}
                    >
                      <Users className="h-3 w-3 mr-1" />
                      Sélectionner les {filterSelectionPreview.matched.toLocaleString('fr-CH')} résultats filtrés
                    </Button>
                    {filterSelectionPreview.matched === 0 && (
                      <span className="text-xs text-muted-foreground">
                        Aucun résultat pour ces filtres.
                      </span>
                    )}
                    {filterSelectionPreview.overCap && (
                      <span className="text-xs text-destructive">
                        Plafond de {filterSelectionPreview.cap.toLocaleString('fr-CH')} dépassé : affinez les filtres.
                      </span>
                    )}
                  </>
                )}
                {filterSelectionPreviewError && (
                  <span role="alert" className="text-xs text-destructive">
                    {filterSelectionPreviewError}
                  </span>
                )}
              </div>
            )}

            {isAdmin && filterSelectionScope === 'filtered' && filterSelectionPreview && (
              <div className="flex flex-wrap items-center gap-2" data-testid="contacts-filter-scope">
                <Badge>{filterSelectionPreview.matched.toLocaleString('fr-CH')} résultats filtrés</Badge>
                <span className="text-xs text-muted-foreground">aperçu serveur</span>
                <Button size="sm" variant="ghost" onClick={() => setFilterSelectionScope('page')}>
                  Revenir à la page
                </Button>
              </div>
            )}

            <Select value={bulkStage} onChange={(e) => setBulkStage(e.target.value)} aria-label="Changer l’étape des prospects sélectionnés">
              <option value="">Changer l’étape…</option>
              {OPEN_CONTACT_STAGES.map((key) => (
                <option key={key} value={key}>{STAGES[key]?.label ?? key}</option>
              ))}
            </Select>
            <Button size="sm" onClick={handleBulkStage} disabled={!bulkStage}>Appliquer</Button>
            {isAdmin && (
              <Button
                size="sm"
                onClick={() => setBulkAssignOpen(true)}
                disabled={filterSelectionScope === 'filtered' && filterSelectionPreview === null}
              >
                <Check className="h-3 w-3 mr-1" /> Attribuer / retirer…
              </Button>
            )}
            {isAdmin && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setLotOpen(true)}
                disabled={selectedIds.size === 0}
                title="Créer un lot daté avec une échéance de couverture"
              >
                Créer un lot…
              </Button>
            )}
            {isAdmin && (
              <Button size="sm" variant="outline" onClick={handleBulkArchive}>
                <Archive className="h-3 w-3 mr-1" /> Archiver
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>
              <X className="h-3 w-3 mr-1" /> Désélectionner
            </Button>
            {/* Sépare les deux notions : « les lignes cochées » et « les villes » ne
                se mélangent jamais dans un même groupe de boutons. */}
            <div className="hidden h-6 w-px self-center bg-border sm:block" aria-hidden="true" />
          </>
        )}
        <div className="flex-1" />
        {/* Une seule entrée d'attribution secondaire : le parcours par ville
            et le renvoi vers la page d'attribution pour les gros lots vivent
            dans le même menu. La barre de sélection reste le chemin principal. */}
        {isAdmin && (
          <SecondaryActionsMenu
            label="Attribution de lots de prospects"
            triggerLabel="Attribuer un lot"
            triggerIcon={<Users className="mr-1 h-3.5 w-3.5" aria-hidden="true" />}
            items={[
              {
                id: 'cities',
                label: 'Affecter par ville…',
                description: 'Tous les prospects de villes entières.',
                icon: <MapPin className="h-4 w-4 text-primary" aria-hidden="true" />,
                onSelect: () => setBulkCitiesOpen(true),
              },
              {
                id: 'attribution',
                label: 'Gros lot : attribution par filtres',
                description: 'Ouvrir la page dédiée pour un lot important.',
                icon: <SlidersHorizontal className="h-4 w-4 text-muted-foreground" aria-hidden="true" />,
                onSelect: () => navigate('/admin/attribution'),
              },
            ]}
          />
        )}
        {/* Export = outil de pilotage, réservé à l'admin. Masqué entièrement
            côté terrain (pas de bouton désactivé qui laisserait croire à un
            droit perdu) ; la vraie garde est serveur (requireRole admin). */}
        {isAdmin && (
          <Button size="sm" variant="outline" onClick={handleExport}>
            <Download className="h-3 w-3 mr-1" aria-hidden="true" /> Export CSV
          </Button>
        )}
      </div>

      {/* Lot filtré annulable 5 minutes. Le panneau ne s'affiche QUE pour le
          mode filtré : le mode ids n'a pas de batchId côté serveur. */}
      {lastBulkBatch && (
        <div
          role="status"
          data-testid="contacts-bulk-undo"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-success/40 bg-success/5 px-4 py-3"
        >
          <CheckCircle2 className="h-5 w-5 shrink-0 text-success" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">
              {lastBulkBatch.changed.toLocaleString('fr-CH')} prospect
              {lastBulkBatch.changed > 1 ? 's' : ''}{' '}
              {lastBulkBatch.assignedTo === null
                ? 'remis à la file partagée'
                : `attribués à ${lastBulkBatch.targetName ?? `compte #${lastBulkBatch.assignedTo}`}`}
              .
            </p>
            <p className="text-xs text-muted-foreground">
              {bulkUndoOpen
                ? `Annulation possible encore ${formatBulkUndoCountdown(bulkUndoRemaining)}.`
                : 'La fenêtre d’annulation de 5 minutes est écoulée ; l’historique conserve la trace du lot.'}
            </p>
            {bulkUndoError && (
              <p role="alert" className="mt-1 text-xs text-destructive">{bulkUndoError}</p>
            )}
          </div>
          {bulkUndoOpen ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void undoBulkAssignment()}
              loading={bulkUndoBusy}
            >
              <Undo2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Annuler
            </Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={() => setLastBulkBatch(null)}>
              Fermer
            </Button>
          )}
        </div>
      )}

      {/* Erreur de chargement : bandeau PERSISTANT, y compris quand des lignes
          précédentes sont encore affichées. « Réessayer » rejoue la requête. */}
      {listError && listState !== 'error' && (
        <ProspectsListErrorBanner
          message={listError}
          onRetry={() => { void loadContacts(); }}
        />
      )}

      {/* États de la liste, puis table (desktop) et cartes (mobile). */}
      {listState === 'loading' && <ProspectsListSkeleton />}

      {listState === 'error' && (
        <ErrorState
          title="Impossible de charger les prospects"
          description={listError}
          onRetry={() => { void loadContacts(); }}
        />
      )}

      {listState === 'empty' && (
        <PortfolioEmptyNotice
          filtered={emptyBecauseFiltered}
          isAdmin={isAdmin}
          onResetFilters={resetAllFilters}
          onRefresh={() => { void loadContacts(); }}
        />
      )}

      {listState === 'table' && (
        <>
          {/* Mobile < md : la table de 1190 px est remplacée par des cartes. */}
          <div className="space-y-2 md:hidden [&>article]:shadow-card">
            <div className="flex items-center justify-between gap-2 px-1">
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={selectedIds.size === visibleContacts.length && visibleContacts.length > 0}
                  onChange={toggleSelectAll}
                  aria-label="Sélectionner tous les prospects de cette page"
                  className="h-5 w-5 rounded border-input accent-primary"
                />
                Tout sélectionner
              </label>
              <span className="text-xs text-muted-foreground">
                {visibleContacts.length} sur cette page
              </span>
            </div>
            {visibleContacts.map((contact) => (
              <ContactCard
                key={contact.id}
                contact={contact}
                selected={selectedIds.has(contact.id)}
                onToggleSelect={() => toggleSelect(contact.id)}
                onOpen={() => openDrawer(contact)}
                ownerLabel={
                  isAdmin
                    ? contact.assignedTo
                      ? teamNameById.get(contact.assignedTo) ?? `Compte #${contact.assignedTo}`
                      : SHARED_QUEUE_LABEL
                    : null
                }
                actions={
                  <RowActionsMenu
                    contact={contact}
                    isHidden={hiddenView || hiddenIds.has(contact.id)}
                    isAdmin={isAdmin}
                    onCall={() => navigate(`/phoning?contact=${contact.id}`)}
                    onView={() => openDrawer(contact)}
                    onEdit={() => handleEdit(contact)}
                    onHide={() => handleHideFromRow(contact)}
                    onArchive={() => handleArchive(contact.id)}
                    onRestore={() => handleRestore(contact.id)}
                  />
                }
              />
            ))}
          </div>

          {/* Desktop >= md : la table complète. */}
          <Card className="hidden md:block">
            <CardContent className="p-0">
          {/*
            tableLayout:fixed sizes columns from the header row. The declared
            widths total more than the panel, so the browser used to shrink every
            column and the new "Dernier appel" column overlapped its own text.
            A min-width makes the card scroll horizontally instead of squeezing.
          */}
          <div ref={setTableWrap} className="min-w-0" data-tour="contacts-table">
          <Table
            caption="Prospects du portefeuille : coordonnées, étape et suivi."
            className="text-sm"
            style={{ tableLayout: 'fixed', width: tableWidth || '100%' }}
          >
            <TableHeader>
              <TableRow className="border-b">
                {/*
                  La case de sélection vit DANS la colonne du nom : la table
                  garde sept colonnes utiles au lieu d'en ajouter une huitième
                  pour une case à cocher. En admin, une huitième colonne
                  « Agent assigné » s'ajoute : c'est l'information qui manquait
                  pour affecter un prospect sans ouvrir sa fiche.
                */}
                <TableHead
                  sortDirection={sortField === 'businessName' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                  className="group relative px-3 text-left font-medium text-muted-foreground"
                  style={{ width: widths.businessName }}
                >
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedIds.size === visibleContacts.length && visibleContacts.length > 0}
                      onChange={toggleSelectAll}
                      aria-label="Sélectionner tous les prospects"
                      className="h-4 w-4 rounded border-input accent-primary"
                    />
                    <button
                      type="button"
                      onClick={() => handleSort('businessName')}
                      className="flex min-w-0 items-center gap-1 text-left"
                    >
                      <span className="truncate">Prospect</span>
                      {sortField === 'businessName' ? (
                        sortDir === 'asc' ? <ChevronUp className="h-3 w-3 flex-shrink-0" /> : <ChevronDown className="h-3 w-3 flex-shrink-0" />
                      ) : (
                        <ArrowUpDown className="h-3 w-3 flex-shrink-0 opacity-30" />
                      )}
                    </button>
                  </div>
                  <HeaderSeparator />
                </TableHead>
                <ResizableTh label="Téléphone" field="phone" widths={widths} onResize={handleColResize} onResizeEnd={handleColResizeEnd} onReset={handleColResizeReset} sortField={sortField} sortDir={sortDir} onSort={handleSort} />
                <ResizableTh label="Ville" field="city" widths={widths} onResize={handleColResize} onResizeEnd={handleColResizeEnd} onReset={handleColResizeReset} sortField={sortField} sortDir={sortDir} onSort={handleSort} />
                <ResizableTh label={ÉTAPE} field="stage" widths={widths} onResize={handleColResize} onResizeEnd={handleColResizeEnd} onReset={handleColResizeReset} sortField={sortField} sortDir={sortDir} onSort={handleSort} />
                {isAdmin && (
                  <TableHead className="group relative px-3 text-left font-medium text-muted-foreground" style={{ width: widths.assignedTo }}>
                    Propriétaire
                    <ColumnResizeHandle
                      field="assignedTo"
                      label="Propriétaire"
                      onPreview={handleColResize}
                      onCommit={handleColResizeEnd}
                      onReset={handleColResizeReset}
                    />
                  </TableHead>
                )}
                <TableHead
                  sortDirection={sortField === 'nextStep' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                  className="relative px-3 text-left align-middle font-medium text-muted-foreground select-none"
                  style={{ width: widths.suivi }}
                >
                  <div
                    className="flex cursor-pointer items-center gap-1"
                    onClick={() => handleSort('nextStep')}
                    title="Trier par prochaine action"
                  >
                    <span className="truncate">Suivi</span>
                    {sortField === 'nextStep' ? (
                      sortDir === 'asc' ? <ChevronUp className="h-3 w-3 flex-shrink-0" /> : <ChevronDown className="h-3 w-3 flex-shrink-0" />
                    ) : (
                      <ArrowUpDown className="h-3 w-3 flex-shrink-0 opacity-30" />
                    )}
                  </div>
                  <HeaderSeparator />
                </TableHead>
                <TableHead className="px-2 text-right font-medium text-muted-foreground" style={{ width: widths.actions }}>Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleContacts.map((contact) => {
                const isHidden = hiddenView || hiddenIds.has(contact.id);
                return (
                  <TableRow key={contact.id}>
                    <TableCell className="min-w-0 px-3 py-[var(--cell-py)]" style={{ width: widths.businessName }}>
                      <div className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(contact.id)}
                          onChange={() => toggleSelect(contact.id)}
                          aria-label={`Sélectionner ${contact.businessName}`}
                          className="h-4 w-4 flex-shrink-0 rounded border-input accent-primary"
                        />
                        <div className="min-w-0 flex-1">
                          <ProspectNameButton
                            contact={contact}
                            onOpen={(item) => openDrawer(item)}
                            truncate
                          />
                          {contact.contactName && (
                            <p className="truncate text-xs text-muted-foreground">{contact.contactName}</p>
                          )}
                        </div>
                        {contact.dnc === 1 && (
                          <DncBadge reason={contact.dncReason} className="flex-shrink-0" />
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="truncate px-3 py-[var(--cell-py)]" style={{ width: widths.phone }}>
                      {contact.phone ? (
                        <a href={`tel:${contact.phone}`} className="text-[13px] tabular-nums text-primary hover:underline">
                          {contact.phone}
                        </a>
                      ) : (
                        <span className="text-xs text-muted-foreground">Aucun numéro</span>
                      )}
                    </TableCell>
                    <TableCell className="truncate px-3 py-[var(--cell-py)]" style={{ width: widths.city }}>{contact.city || '-'}</TableCell>
                    <TableCell className="px-3 py-[var(--cell-py)]" style={{ width: widths.stage }}>
                      <StageBadge stage={contact.stage} />
                    </TableCell>
                    {isAdmin && (
                      <TableCell className="truncate px-3 py-[var(--cell-py)] text-xs" style={{ width: widths.assignedTo }}>
                        {contact.assignedTo ? (
                          <span title={teamNameById.get(contact.assignedTo) ?? `Compte #${contact.assignedTo}`}>
                            {teamNameById.get(contact.assignedTo) ?? `Compte #${contact.assignedTo}`}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">{SHARED_QUEUE_LABEL}</span>
                        )}
                      </TableCell>
                    )}
                    <TableCell className="px-3 py-[var(--cell-py)]" style={{ width: widths.suivi }}>
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span
                          className="truncate text-xs"
                          title={contact.lastCallAt
                            ? `${formatDate(contact.lastCallAt)} · ${contact.lastCallResult ? callResultLabel(contact.lastCallResult) : 'Appelé'}${contact.callCount ? ` · ${contact.callCount} appels` : ''}`
                            : 'Jamais appelé'}
                        >
                          {contact.lastCallAt
                            ? `${formatDate(contact.lastCallAt)} · ${contact.lastCallResult ? callResultLabel(contact.lastCallResult) : 'Appelé'}${contact.callCount ? ` · ${contact.callCount}×` : ''}`
                            : <span className="text-muted-foreground">Jamais appelé</span>}
                        </span>
                        <span
                          className="truncate text-xs text-muted-foreground"
                          title={[contact.nextStepAt ? formatDate(contact.nextStepAt) : null, contact.nextStep].filter(Boolean).join(' · ') || 'Aucune relance'}
                        >
                          {contact.nextStepAt || contact.nextStep
                            ? [contact.nextStepAt ? formatDate(contact.nextStepAt) : null, contact.nextStep].filter(Boolean).join(' · ')
                            : 'Aucune relance'}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="px-2 py-[var(--cell-py)] text-right">
                      <RowActionsMenu
                        contact={contact}
                        isHidden={isHidden}
                        isAdmin={isAdmin}
                        onCall={() => navigate(`/phoning?contact=${contact.id}`)}
                        onView={() => openDrawer(contact)}
                        onEdit={() => handleEdit(contact)}
                        onHide={() => handleHideFromRow(contact)}
                        onArchive={() => handleArchive(contact.id)}
                        onRestore={() => handleRestore(contact.id)}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          </div>
            </CardContent>
          </Card>
        </>
      )}

      {/* Pagination */}
      {listState === 'table' && totalPages > 1 && (
        <div className="flex justify-center gap-2">
          <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Précédent</Button>
          <span className="flex items-center px-4 text-sm text-muted-foreground">Page {page} / {totalPages}</span>
          <Button variant="outline" disabled={page === totalPages} onClick={() => setPage(page + 1)}>Suivant</Button>
        </div>
      )}

      {/* Affectation en masse par ville — déclenchée depuis la barre d'actions. */}
      {isAdmin && (
        <BulkAssignCitiesDialog
          open={bulkCitiesOpen}
          onClose={() => setBulkCitiesOpen(false)}
          cities={cities}
          cityCounts={cityCounts}
          activeTeam={activeTeam}
          disabledTeamCount={disabledTeamCount}
          onPreview={handlePreviewParVille}
          onApplied={(message) => {
            toast(message, 'success');
            setSelectedIds(new Set());
            loadContacts();
          }}
        />
      )}

      {/* A5 — confirmation de l'affectation / du retrait depuis la sélection.
          Un seul dialogue pour les deux périmètres (page cochée ou filtres). */}
      {isAdmin && (
        <BulkAssignSelectionDialog
          open={bulkAssignOpen}
          onClose={() => setBulkAssignOpen(false)}
          scope={filterSelectionScope}
          selectedIds={[...selectedIds]}
          selectedCount={selectedIds.size}
          filters={attributionFilters}
          agents={assignableAgents}
          omittedFilters={attributionScope.omitted}
          onApplied={handleBulkSelectionApplied}
        />
      )}

      {isAdmin && (
        <CreateLotDialog
          open={lotOpen}
          contactIds={[...selectedIds]}
          onClose={() => setLotOpen(false)}
          onCreated={(result) => {
            toast(
              `${result.matched} prospect(s) dans le lot — échéance ${new Date(result.dueAt).toLocaleDateString('fr-CH')}.`,
              'success',
            );
            setSelectedIds(new Set());
            loadContacts();
          }}
        />
      )}

      {/* Roster entière : c'est ContactEditDialog qui refuse un destinataire
            désactivé (et qui sait nommer le destinataire actuel s'il l'est),
            donc lui passer la roster déjà filtrée le rendrait aveugle. */}
      <ContactEditDialog
        open={showForm}
        contact={editingContact}
        isAdmin={isAdmin}
        team={team}
        onClose={() => { setShowForm(false); setEditingContact(null); }}
        onSaved={handleSaved}
      />

      {/* Panneau latéral « Vue prospect » (Lot 3) : ouvert par le nom de la ligne. */}
      <ProspectDrawer
        open={!!drawerContact}
        contact={drawerContact}
        isAdmin={isAdmin}
        initialTab={drawerTab}
        refreshToken={drawerRefresh}
        onClose={() => setDrawerContact(null)}
        onEdit={(contact) => {
          setDrawerContact(contact);
          handleEdit(contact);
        }}
        onToggleHidden={(contact, hidden) => toggleHiddenPreference(contact, hidden)}
        onArchive={(contact) => {
          setDrawerContact(null);
          handleArchive(contact.id);
        }}
      />

      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archiver ce prospect ?"
        description="Il disparaîtra des listes, mais ses appels, devis et recommandations seront conservés."
        confirmLabel="Archiver"
        destructive
        onConfirm={doArchive}
        onClose={() => setArchiveTarget(null)}
      />
      <ConfirmDialog
        open={confirmBulkArchive}
        title={`Archiver ${selectedIds.size} prospects ?`}
        description="Ils disparaîtront des listes. Appels, devis et recommandations seront conservés et restaurables."
        confirmLabel="Archiver"
        destructive
        onConfirm={doBulkArchive}
        onClose={() => setConfirmBulkArchive(false)}
      />
    </div>
  );
}
