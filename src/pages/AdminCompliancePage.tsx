import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { ComplianceTab } from './AdminPilotagePage';

/**
 * CONFORMITÉ — page canonique `/admin/conformite`.
 *
 * Elle vivait dans un onglet de Pilotage (`?tab=conformite`), ce qui activait
 * deux entrées de navigation à la fois. La page a maintenant une URL stable,
 * un titre propre et une seule porte d'entrée.
 */
export function AdminCompliancePage() {
  return (
    <div className="space-y-6" data-testid="admin-compliance">
      <div className="px-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <ShieldCheck className="h-5 w-5 text-primary" aria-hidden="true" />
          Conformité
        </h1>
        <p className="text-sm text-muted-foreground">
          Preuves d&apos;opt-out, politique de rétention, purge et journal d&apos;audit.
          Chaque action est tracée.
        </p>
      </div>
      <ComplianceTab />
    </div>
  );
}
