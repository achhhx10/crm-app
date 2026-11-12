import React from 'react';
import { cn } from '../../lib/utils';

/**
 * Densité verticale des cellules. `normal` est la densité historique de la
 * primitive ; `compact` convient aux écrans d'administration denses.
 */
export type TableDensity = 'normal' | 'compact';

const TableDensityContext = React.createContext<TableDensity>('normal');

export interface TableProps extends React.HTMLAttributes<HTMLTableElement> {
  /**
   * Description accessible du tableau. Rendue en `<caption class="sr-only">`
   * pour que chaque table ait un nom lisible par les lecteurs d'écran sans
   * alourdir l'interface.
   */
  caption?: React.ReactNode;
  /** Densité des en-têtes et cellules (défaut : `normal`). */
  density?: TableDensity;
  /** Classes du conteneur scrollable (bordure, arrondi, visibilité…). */
  containerClassName?: string;
}

export function Table({
  className = '',
  containerClassName = '',
  caption,
  density = 'normal',
  children,
  ...props
}: TableProps) {
  return (
    <TableDensityContext.Provider value={density}>
      <div
        className={cn('relative w-full overflow-x-auto rounded-lg bg-card', containerClassName)}
        data-slot="table-container"
      >
        <table
          data-slot="table"
          data-density={density}
          className={cn('w-full caption-bottom text-sm', className)}
          {...props}
        >
          {caption ? <caption className="sr-only">{caption}</caption> : null}
          {children}
        </table>
      </div>
    </TableDensityContext.Provider>
  );
}

export function TableHeader({ className = '', children, ...props }: React.HTMLAttributes<HTMLTableSectionElement>) {
  return (
    <thead
      className={cn(
        '[&_tr]:border-b [&_tr]:border-border [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-surface-raised',
        className,
      )}
      {...props}
    >
      {children}
    </thead>
  );
}

export function TableBody({ className = '', children, ...props }: React.HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody className={cn('[&_tr:last-child]:border-0', className)} {...props}>{children}</tbody>;
}

export function TableRow({ className = '', children, ...props }: React.HTMLAttributes<HTMLTableRowElement>) {
  return (
    <tr
      className={cn(
        'h-row border-b border-border/80 transition-colors hover:bg-surface-hover/50 data-[state=selected]:bg-primary/10',
        className,
      )}
      {...props}
    >
      {children}
    </tr>
  );
}

export interface TableHeadProps extends React.ThHTMLAttributes<HTMLTableCellElement> {
  /**
   * État de tri de la colonne, mappé sur `aria-sort`. `none` marque une
   * colonne triable mais non triée ; omettre la prop pour une colonne non
   * triable. L'attribut natif `aria-sort` reste accepté.
   */
  sortDirection?: 'ascending' | 'descending' | 'none';
}

export function TableHead({
  className = '',
  scope = 'col',
  sortDirection,
  'aria-sort': ariaSort,
  children,
  ...props
}: TableHeadProps) {
  const density = React.useContext(TableDensityContext);
  return (
    <th
      scope={scope}
      aria-sort={sortDirection ?? ariaSort}
      className={cn(
        // Casse normale : les Capitales espacées sont réservées aux micro-libellés,
        // pas aux en-têtes de colonnes qui doivent rester lisibles en 11-12 px.
        'text-left align-middle text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground [&:has([role=checkbox])]:pr-0',
        // Densité : la hauteur suit la variable `--row-height` (46/36 px) et
        // le padding vertical suit `--cell-py` (12/8 px).
        density === 'compact' ? 'h-9 px-3 py-2' : 'h-row px-4 py-[var(--cell-py)]',
        className,
      )}
      {...props}
    >
      {children}
    </th>
  );
}

export function TableCell({ className = '', children, ...props }: React.TdHTMLAttributes<HTMLTableCellElement>) {
  const density = React.useContext(TableDensityContext);
  return (
    <td
      className={cn(
        'align-middle [&:has([role=checkbox])]:pr-0',
        // `p-4` conserve le padding horizontal historique ; la surcharge
        // verticale tokenisée pilote la densité sans casser les overrides.
        density === 'compact' ? 'px-3 py-2' : 'p-4 py-[var(--cell-py)]',
        className,
      )}
      {...props}
    >
      {children}
    </td>
  );
}
