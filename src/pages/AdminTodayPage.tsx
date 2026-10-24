import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  GraduationCap,
  Inbox,
  RefreshCw,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { ActionsPanel, type ActionItem } from '../components/bits/ActionsPanel';
import { api, type TrainingAdminOverview } from '../lib/api';
import type { Contact } from '../types';

type ActionsPayload = {
  total: number;
  counts: { followup: number; stale_quote: number; cold_hot: number };
  thresholds: { staleQuoteAfterDays: number; coldHotAfterDays: number };
  items: ActionItem[];
  note?: string;
};

type UnassignedPayload = { contacts: Contact[]; total: number };

/**
 * MA JOURNÉE — ADMIN.
 *
 * Distincte du Tableau de bord global (`/`) : ici, l'admin ne lit pas les KPI
 * de l'équipe, il voit ce qui l'attend PERSONNELLEMENT aujourd'hui. Les
 * données viennent du serveur (actions dues, prospects non assignés,
 * certifications) ; aucun compteur n'est recalculé dans le navigateur.
 */
export function AdminTodayPage() {
  const [actions, setActions] = useState<ActionsPayload | null>(null);
  const [training, setTraining] = useState<TrainingAdminOverview | null>(null);
  const [unassigned, setUnassigned] = useState<UnassignedPayload>({ contacts: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [due, overview, unassignedPage] = await Promise.all([
      api.dashboard.actions().catch(() => null),
      api.adminTraining.overview().catch(() => null),
      api.contacts
        .list({
          assignedTo: 'unassigned',
          page: '1',
          limit: '5',
          archived: 'exclude',
          dnc: 'exclude',
        })
        .catch(() => null),
    ]);
    setActions(due);
    setTraining(overview);
    setUnassigned({
      contacts: (unassignedPage?.contacts ?? []) as Contact[],
      total: Number(unassignedPage?.total ?? 0),
    });
    if (!due && !overview && !unassignedPage) {
      setError('Impossible de charger votre journée. Réessayez dans un instant.');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
    // La file et les certifications bougent pendant la journée. Un
    // rafraîchissement discret évite de devoir recharger la page.
    const timer = setInterval(() => void load(), 120_000);
    return () => clearInterval(timer);
  }, [load]);

  const today = new Date().toLocaleDateString('fr-CH', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });

  const blocked = training?.global.blocked ?? null;
  const pendingRoleplays = training?.global.pendingRoleplays ?? null;

  return (
    <div className="space-y-6" data-testid="admin-today">
      <div className="flex flex-wrap items-start justify-between gap-3 px-1">
        <div>
          <h1 className="text-2xl font-bold">Ma journée</h1>
          <p className="text-sm text-muted-foreground">
            {today} · ce qui m&apos;attend personnellement aujourd&apos;hui.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Actualiser
        </Button>
      </div>

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      {actions && actions.items.length > 0 ? (
        <ActionsPanel items={actions.items} thresholds={actions.thresholds} />
      ) : (
        !loading && (
          <Card>
            <CardContent className="flex items-center gap-3 p-5 text-sm text-muted-foreground">
              <CheckCircle2 className="h-5 w-5 text-success" aria-hidden="true" />
              Aucune action due dans les critères actuels. Les prospects non assignés restent
              visibles ci-dessous.
            </CardContent>
          </Card>
        )
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <ShortcutCard
          icon={Users}
          title="Prospects non assignés"
          value={unassigned.total}
          description="À couvrir ou à laisser dans la file partagée."
          to="/contacts?assignedTo=unassigned"
          linkLabel="Ouvrir les prospects"
        />
        <ShortcutCard
          icon={ShieldAlert}
          title="Certifications bloquées"
          value={blocked}
          description="Agents qui ne peuvent pas encore travailler."
          to="/admin/formation"
          linkLabel="Ouvrir la formation"
        />
        <ShortcutCard
          icon={ClipboardCheck}
          title="Jeux de rôle à relire"
          value={pendingRoleplays}
          description="Décisions de certification en attente."
          to="/admin/formation"
          linkLabel="Relire"
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Inbox className="h-4 w-4 text-primary" aria-hidden="true" />
              Derniers prospects non assignés
            </CardTitle>
            <CardDescription>
              Les cinq derniers entrants sans propriétaire. Le filtre complet est sur la page
              Prospects.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {unassigned.contacts.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Aucun prospect non assigné.
              </p>
            ) : (
              <ul className="divide-y">
                {unassigned.contacts.map((contact) => (
                  <li key={contact.id} className="flex items-center gap-3 py-2">
                    <div className="min-w-0 flex-1">
                      <Link
                        to={`/contacts/${contact.id}`}
                        className="truncate text-sm font-medium hover:underline"
                      >
                        {contact.businessName}
                      </Link>
                      <p className="truncate text-xs text-muted-foreground">
                        {[contact.city, contact.phone].filter(Boolean).join(' · ') || 'Coordonnées absentes'}
                      </p>
                    </div>
                    <Button asChild size="sm" variant="ghost">
                      <Link to={`/contacts/${contact.id}`} aria-label={`Ouvrir ${contact.businessName}`}>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </Link>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GraduationCap className="h-4 w-4 text-primary" aria-hidden="true" />
              Agents à certifier
            </CardTitle>
            <CardDescription>
              Les premiers blocages à traiter. La console Formation donne le détail et les
              actions.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!training || training.blockingList.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Aucun agent bloqué.
              </p>
            ) : (
              <ul className="space-y-3">
                {training.blockingList.slice(0, 5).map((entry) => (
                  <li key={entry.userId} className="rounded-lg border border-border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Link to={`/admin/agents/${entry.userId}`} className="text-sm font-medium hover:underline">
                        {entry.name}
                      </Link>
                      <Badge variant="warning">Bloqué</Badge>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{entry.blockReason}</p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function ShortcutCard({
  icon: Icon,
  title,
  value,
  description,
  to,
  linkLabel,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  value: number | null;
  description: string;
  to: string;
  linkLabel: string;
}) {
  return (
    <Card className="h-full">
      <CardContent className="flex h-full flex-col p-5">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Icon className="h-4 w-4" aria-hidden="true" />
          </span>
          <p className="text-sm font-medium text-muted-foreground">{title}</p>
        </div>
        <p className="mt-3 font-mono text-3xl font-semibold tabular-nums">
          {value === null ? '—' : value.toLocaleString('fr-CH')}
        </p>
        <p className="mt-1 flex-1 text-xs text-muted-foreground">{description}</p>
        <Button asChild variant="outline" size="sm" className="mt-4 self-start">
          <Link to={to}>{linkLabel}</Link>
        </Button>
      </CardContent>
    </Card>
  );
}
