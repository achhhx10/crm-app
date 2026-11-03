import React from 'react';
import { Flag } from 'lucide-react';
import { ModerationPage } from './admin/ModerationPage';

/**
 * MODÉRATION — page canonique `/admin/moderation`.
 *
 * Elle est réservée à l'administration (`admin: true` dans le module de
 * routes). L'écran ne fait qu'une chose : traiter les signalements de
 * messages. Les canaux directs y sont volontairement opaques (aucun aperçu,
 * aucun lien), même pour un admin non participant.
 */
export function AdminModerationPage() {
  return (
    <div className="space-y-6" data-testid="admin-moderation">
      <div className="px-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <Flag className="h-5 w-5 text-primary" aria-hidden="true" />
          Modération
        </h1>
        <p className="text-sm text-muted-foreground">
          File des signalements de messages : résoudre, rejeter ou supprimer le message signalé.
          Chaque décision est auditée.
        </p>
      </div>
      <ModerationPage />
    </div>
  );
}
