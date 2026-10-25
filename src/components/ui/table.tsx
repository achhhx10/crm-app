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
        className={cn('relative w-full overflow-auto bg-card', containerClassName)}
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
  return <thead className={cn('[&_tr]:border-b [&_tr]:border-border [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-card', className)} {...props}>{children}</thead>;
}

export function TableBody({ className = '', children, ...props }: React.HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody className={cn('[&_tr:last-child]:border-0', className)} {...props}>{children}</tbody>;
}

export function TableRow({ className = '', children, ...props }: React.HTMLAttributes<HTMLTableRowElement>) {
  return <tr className={cn('border-b border-border transition-colors hover:bg-muted/40 data-[state=selected]:bg-accent', className)} {...props}>{children}</tr>;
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
        'text-left align-middle text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground [&:has([role=checkbox])]:pr-0',
        density === 'compact' ? 'h-9 px-3' : 'h-11 px-4',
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
        density === 'compact' ? 'px-3 py-2' : 'px-4 py-3',
        className,
      )}
      {...props}
    >
      {children}
    </td>
  );
}
