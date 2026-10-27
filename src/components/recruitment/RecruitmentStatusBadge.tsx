import React from 'react';
import { Badge, type BadgeVariant } from '../ui/badge';
import type { RecruitmentStatus } from '../../lib/api';

export const RECRUITMENT_STATUS_LABELS: Record<RecruitmentStatus, string> = {
  invited: 'Invitation envoyée',
  email_confirmed: 'Email confirmé',
  pending_admin: 'À valider',
  approved: 'Approuvée',
  account_created: 'Compte créé',
  rejected: 'Refusée',
  expired: 'Expirée',
};

const VARIANTS: Record<RecruitmentStatus, BadgeVariant> = {
  invited: 'outline',
  email_confirmed: 'info',
  pending_admin: 'warning',
  approved: 'info',
  account_created: 'success',
  rejected: 'destructive',
  expired: 'outline',
};

export function RecruitmentStatusBadge({ status }: { status: RecruitmentStatus }) {
  return <Badge variant={VARIANTS[status]}>{RECRUITMENT_STATUS_LABELS[status]}</Badge>;
}
