import React from 'react';
import { Badge, BadgeVariant } from './badge';
import { cn } from '../../lib/utils';
import { normalizeRole, roleLabel } from '../../lib/permissions';
import { Shield, User } from 'lucide-react';
import {
  ÉTAPE,
  NE_PAS_APPELER,
  VENTE,
  callResultLabel,
  dncReasonLabel,
  saleStatusLabel,
  stageColor,
  stageLabel,
} from '../../lib/vocabulary';

const CALL_RESULT_VARIANTS: Record<string, BadgeVariant> = {
  rdv_obtenu: 'success',
  interesse: 'warning',
  pas_interesse: 'destructive',
  messagerie: 'outline',
  pas_decroche: 'outline',
};

export function CallResultBadge({ result, className = '' }: { result: string | null | undefined; className?: string }) {
  return (
    <Badge variant={CALL_RESULT_VARIANTS[result || ''] || 'outline'} className={cn('whitespace-nowrap', className)}>
      {callResultLabel(result)}
    </Badge>
  );
}

export function StageBadge({ stage, className = '' }: { stage: string | null | undefined; className?: string }) {
  const label = stageLabel(stage);
  return (
    <Badge
      variant='outline'
      title={`${ÉTAPE} : ${label}`}
      className={cn('border-transparent', stageColor(stage), 'whitespace-nowrap', className)}
    >
      {label}
    </Badge>
  );
}

const DEAL_STATUS_META: Record<string, { label: string; variant: BadgeVariant }> = {
  en_cours: { label: saleStatusLabel('en_cours'), variant: 'info' },
  signe: { label: saleStatusLabel('signe'), variant: 'success' },
  perdu: { label: saleStatusLabel('perdu'), variant: 'destructive' },
};

export function DealStatusBadge({ status, className = '' }: { status: string | null | undefined; className?: string }) {
  const label = saleStatusLabel(status);
  const meta = DEAL_STATUS_META[status || ''] || { label, variant: 'secondary' as BadgeVariant };
  return (
    <Badge variant={meta.variant} title={`${VENTE} : ${label}`} className={cn('whitespace-nowrap', className)}>
      {meta.label}
    </Badge>
  );
}

export { DEAL_STATUS_META as DEAL_STATUSES };

const REFERRAL_STATUS_META: Record<string, { label: string; variant: BadgeVariant }> = {
  contacte: { label: 'Contacté', variant: 'info' },
  en_attente: { label: 'En attente', variant: 'warning' },
  signe: { label: 'Convertie', variant: 'success' },
  perdu: { label: 'Perdu', variant: 'destructive' },
};

/** Accepts the legacy French values written by older builds. */
export function normaliseReferralStatus(value: string | null | undefined): string {
  if (value === 'convertie') return 'signe';
  if (value === 'perdue') return 'perdu';
  return value || 'contacte';
}

export function ReferralStatusBadge({ status, className = '' }: { status: string | null | undefined; className?: string }) {
  const canonical = normaliseReferralStatus(status);
  const meta = REFERRAL_STATUS_META[canonical] || { label: canonical, variant: 'outline' as BadgeVariant };
  return (
    <Badge variant={meta.variant} className={cn('whitespace-nowrap', className)}>
      {meta.label}
    </Badge>
  );
}

export function DncBadge({
  reason,
  className = '',
  children,
}: {
  reason?: string | null;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <Badge variant='destructive' title={dncReasonLabel(reason)} className={cn('whitespace-nowrap', className)}>
      {children ?? NE_PAS_APPELER}
    </Badge>
  );
}

export function RoleBadge({ role, className = '' }: { role: string | null | undefined; className?: string }) {
  // `roleLabel` normalise déjà l'alias historique `demarcheur` : un compte
  // hérité s'affiche « Agent », jamais avec l'ancien libellé.
  const label = roleLabel(role);

  return normalizeRole(role) === 'admin' ? (
    <Badge className={className}>
      <span className='flex items-center gap-1'>
        <Shield className='h-3 w-3' /> {label}
      </span>
    </Badge>
  ) : (
    <Badge variant='secondary' className={className}>
      <span className='flex items-center gap-1'>
        <User className='h-3 w-3' /> {label}
      </span>
    </Badge>
  );
}
