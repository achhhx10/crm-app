import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Page } from '../components/Page';
import { Button, Card, EmptyState, Field, Input, Select, Sheet } from '../components/ui';

/** Date courte en français, sans dépendance : même rendu que le web. */
function formatDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/**
 * État du compte, sur le modèle visuel de l'écran web (`AccountStateBadge`) :
 * une pastille colorée, pour qu'on ne doive pas lire la ligne entière.
 * Actif → vert discret ; désactivé → couleur destructive + la date, qui répond
 * à « depuis quand ? ».
 */
function AccountStateBadge({ disabledAt }: { disabledAt?: string | null }) {
  if (!disabledAt) {
    return (
      <span className="px-2.5 py-1 rounded-full text-[12px] font-semibold whitespace-nowrap bg-green-500/15 text-green-600 dark:text-green-400">
        Actif
      </span>
    );
  }
  return (
    <span
      className="px-2.5 py-1 rounded-full text-[12px] font-semibold whitespace-nowrap bg-destructive/10 text-destructive"
      title={`Compte désactivé le ${formatDate(disabledAt)}`}
    >
      Désactivé · {formatDate(disabledAt)}
    </span>
  );
}

export function UsersPage() {
  const [users, setUsers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'demarcheur' });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function refresh() {
    setLoading(true);
    try {
      // Roster COMPLÈTE : `disabledAt` est renvoyé par l'API, un rep parti doit
      // rester listable ici. On ne filtre pas la source — on l'affiche.
      setUsers(await api.auth.users());
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  async function create() {
    if (!form.name.trim() || !form.email.trim() || !form.password) {
      setError('Nom, email et mot de passe requis');
      return;
    }
    if (form.password.length < 8) {
      setError('Mot de passe : 8 caractères minimum');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await api.auth.createUser({ ...form, name: form.name.trim(), email: form.email.trim() });
      setShowNew(false);
      setForm({ name: '', email: '', password: '', role: 'demarcheur' });
      refresh();
    } catch (e: any) {
      setError(e.message || 'Erreur');
    } finally {
      setSaving(false);
    }
  }

  const disabledCount = users.filter((u) => u?.disabledAt).length;

  return (
    <Page
      title="Utilisateurs"
      back
      action={
        <button onClick={() => setShowNew(true)} aria-label="Nouvel utilisateur" className="min-h-[48px] px-4 rounded-full bg-primary text-primary-foreground font-semibold mr-1">
          + Nouveau
        </button>
      }
    >
      {loading ? (
        <p className="text-center text-muted-foreground py-10">Chargement…</p>
      ) : users.length === 0 ? (
        <EmptyState icon={<span className="text-[36px]">👥</span>} title="Aucun utilisateur" />
      ) : (
        <>
          {users.map((u) => (
            <Card key={u.id}>
              <div className="flex items-start justify-between gap-2">
                <p className={`font-bold ${u?.disabledAt ? 'text-muted-foreground line-through' : ''}`}>{u.name}</p>
                <AccountStateBadge disabledAt={u?.disabledAt} />
              </div>
              <p className="text-[14px] text-muted-foreground">{u.email} · {u.role}</p>
            </Card>
          ))}
          {disabledCount > 0 && (
            <p className="text-[13px] text-muted-foreground">
              {disabledCount} compte{disabledCount > 1 ? 's' : ''} désactivé{disabledCount > 1 ? 's' : ''} — ne
              peuvent plus recevoir de prospects, mais restent listés et réactivables.
            </p>
          )}
        </>
      )}

      <Sheet open={showNew} onClose={() => setShowNew(false)} title="Nouvel utilisateur">
        <div className="flex flex-col gap-3">
          <Field label="Nom *">
            <Input value={form.name} onChange={(e: any) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Email *">
            <Input type="email" value={form.email} onChange={(e: any) => setForm({ ...form, email: e.target.value })} />
          </Field>
          <Field label="Mot de passe * (8+ caractères)">
            <Input type="password" value={form.password} onChange={(e: any) => setForm({ ...form, password: e.target.value })} />
          </Field>
          <Field label="Rôle">
            <Select value={form.role} onChange={(e: any) => setForm({ ...form, role: e.target.value })}>
              <option value="demarcheur">Démarcheur</option>
              <option value="admin">Admin</option>
            </Select>
          </Field>
          {error && <p className="text-destructive text-[14px]">{error}</p>}
          <Button onClick={create} disabled={saving}>{saving ? '…' : 'Créer'}</Button>
        </div>
      </Sheet>
    </Page>
  );
}
