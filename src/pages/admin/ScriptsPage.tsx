import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  FileText,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { ConfirmDialog } from '../../components/ui/confirm-dialog';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';
import { useToast } from '../../components/ui/toast';
import {
  api,
  SCRIPT_KINDS,
  SCRIPT_KIND_LABELS,
  type ScriptInput,
  type ScriptKind,
  type ScriptRow,
} from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { OBJECTIONS, STAGES } from '../../lib/utils';
import { previewContact, renderScriptBody, SCRIPT_PLACEHOLDERS } from '../phoning/scriptSelection';

/** Langues proposées à la création — mêmes valeurs que le référentiel 0001. */
const SCRIPT_LANGUAGES = [
  { value: 'fr', label: 'Français' },
  { value: 'de', label: 'Allemand' },
  { value: 'it', label: 'Italien' },
  { value: 'en', label: 'Anglais' },
];

const ALL = '';

interface ScriptFormState {
  language: string;
  kind: ScriptKind;
  title: string;
  body: string;
  position: string;
  active: boolean;
  stage: string;
  objection: string;
}

function emptyForm(): ScriptFormState {
  return {
    language: 'fr',
    kind: 'appel',
    title: '',
    body: '',
    position: '0',
    active: true,
    stage: '',
    objection: '',
  };
}

function formFromRow(row: ScriptRow): ScriptFormState {
  return {
    language: row.language || 'fr',
    kind: (SCRIPT_KINDS as readonly string[]).includes(row.kind) ? (row.kind as ScriptKind) : 'appel',
    title: row.title,
    body: row.body,
    position: String(row.position ?? 0),
    active: row.active !== false,
    stage: row.stage ?? '',
    objection: row.objection ?? '',
  };
}

/** Libellé lisible d'une objection : clé canonique, sinon texte libre. */
export function objectionLabel(value: string | null): string | null {
  if (!value) return null;
  return OBJECTIONS[value] ?? value;
}

function stageLabel(value: string | null): string {
  if (!value) return 'Tous les stades';
  return STAGES[value]?.label ?? value;
}

function kindLabel(value: string): string {
  return SCRIPT_KIND_LABELS[value as ScriptKind] ?? value;
}

/**
 * Formulaire de création / édition.
 *
 * Monté seulement quand la boîte est ouverte : l'état part donc toujours de la
 * ligne éditée, jamais d'un formulaire précédent à moitié rempli.
 */
function ScriptFormDialog({
  initial,
  onClose,
  onSaved,
}: {
  initial: ScriptRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { user } = useAuth();
  const { toast } = useToast();
  const [form, setForm] = useState<ScriptFormState>(() => (initial ? formFromRow(initial) : emptyForm()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const patch = (values: Partial<ScriptFormState>) => setForm((current) => ({ ...current, ...values }));

  const preview = useMemo(
    () => renderScriptBody(form.body || 'Le texte du script apparaîtra ici.', {
      contact: previewContact(),
      userName: user?.name,
    }),
    [form.body, user?.name],
  );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);

    if (!form.title.trim()) {
      setError('Le titre est obligatoire.');
      return;
    }
    if (!form.body.trim()) {
      setError('Le texte du script est obligatoire.');
      return;
    }
    const position = Number(form.position);
    if (!Number.isInteger(position) || position < 0 || position > 999) {
      setError('La position doit être un entier entre 0 et 999.');
      return;
    }

    const payload: ScriptInput = {
      language: form.language,
      kind: form.kind,
      title: form.title.trim(),
      body: form.body,
      position,
      active: form.active,
      stage: form.stage || null,
      objection: form.objection.trim() || null,
    };

    setSaving(true);
    try {
      if (initial) {
        await api.scripts.update(initial.id, payload);
        toast('Argumentaire mis à jour', 'success');
      } else {
        await api.scripts.create(payload);
        toast('Argumentaire créé', 'success');
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Enregistrement impossible.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={onClose} className="max-w-2xl">
      <DialogHeader>
        <DialogTitle>{initial ? 'Modifier l’argumentaire' : 'Nouvel argumentaire'}</DialogTitle>
      </DialogHeader>

      <form onSubmit={submit} className="mt-4 space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <label htmlFor="script-title" className="text-xs font-medium">
              Titre <span className="text-destructive">*</span>
            </label>
            <Input
              id="script-title"
              value={form.title}
              onChange={(event) => patch({ title: event.target.value })}
              maxLength={160}
              placeholder="Ouverture — prospect sans site"
              required
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="script-language" className="text-xs font-medium">Langue</label>
            <Select
              id="script-language"
              value={form.language}
              onChange={(event) => patch({ language: event.target.value })}
            >
              {SCRIPT_LANGUAGES.map((language) => (
                <option key={language.value} value={language.value}>{language.label}</option>
              ))}
            </Select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="script-kind" className="text-xs font-medium">Type</label>
            <Select
              id="script-kind"
              value={form.kind}
              onChange={(event) => patch({ kind: event.target.value as ScriptKind })}
            >
              {SCRIPT_KINDS.map((kind) => (
                <option key={kind} value={kind}>{SCRIPT_KIND_LABELS[kind]}</option>
              ))}
            </Select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="script-stage" className="text-xs font-medium">Stade du prospect</label>
            <Select
              id="script-stage"
              value={form.stage}
              onChange={(event) => patch({ stage: event.target.value })}
            >
              <option value="">Toutes</option>
              {Object.entries(STAGES).map(([value, meta]) => (
                <option key={value} value={value}>{meta.label}</option>
              ))}
            </Select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="script-position" className="text-xs font-medium">Position</label>
            <Input
              id="script-position"
              type="number"
              min={0}
              max={999}
              value={form.position}
              onChange={(event) => patch({ position: event.target.value })}
            />
          </div>

          <div className="space-y-1.5 sm:col-span-2">
            <label htmlFor="script-objection" className="text-xs font-medium">Objection traitée</label>
            <Input
              id="script-objection"
              list="script-objection-options"
              value={form.objection}
              onChange={(event) => patch({ objection: event.target.value })}
              maxLength={80}
              placeholder="Aucune — ou choisissez / saisissez une objection"
            />
            <datalist id="script-objection-options">
              {Object.entries(OBJECTIONS).map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </datalist>
            <p className="text-[11px] text-muted-foreground">
              Clé canonique attendue par le compte rendu d’appel. « Aucune » laisse le script disponible pour toutes les objections.
            </p>
          </div>

          <div className="space-y-1.5 sm:col-span-2">
            <label htmlFor="script-body" className="text-xs font-medium">
              Texte <span className="text-destructive">*</span>
            </label>
            <textarea
              id="script-body"
              value={form.body}
              onChange={(event) => patch({ body: event.target.value })}
              maxLength={4000}
              rows={5}
              required
              placeholder="« Bonjour, je suis {votre nom} de {agence}… »"
              className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
            <p className="text-[11px] text-muted-foreground">
              Placeholders : {SCRIPT_PLACEHOLDERS.join(' · ')}
            </p>
          </div>
        </div>

        <div className="rounded-lg border bg-muted/25 p-3">
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Aperçu
          </p>
          <p className="whitespace-pre-wrap text-sm leading-relaxed">{preview}</p>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.active}
            onChange={(event) => patch({ active: event.target.checked })}
            className="h-4 w-4 rounded border-input"
          />
          Script actif — visible par les agents dans le poste d’appel
        </label>

        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Annuler
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? 'Enregistrement…' : initial ? 'Enregistrer' : 'Créer'}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/**
 * BIBLIOTHÈQUE DE SCRIPTS (admin).
 *
 * Le serveur est la seule autorité : cette page n'est montée que sous
 * `AdminRoute`, et toutes les écritures y sont de toute façon refusées aux
 * agents (403). Elle lit l'actif ET l'inactif (`includeInactive`) pour
 * pouvoir réactiver un texte retiré sans le recréer.
 */
export function ScriptsPage() {
  const { toast } = useToast();

  const [scripts, setScripts] = useState<ScriptRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [languageFilter, setLanguageFilter] = useState(ALL);
  const [kindFilter, setKindFilter] = useState(ALL);
  const [stageFilter, setStageFilter] = useState(ALL);
  const [search, setSearch] = useState('');

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ScriptRow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScriptRow | null>(null);
  const [togglingId, setTogglingId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.scripts.list({
        includeInactive: true,
        language: languageFilter || undefined,
        kind: kindFilter || undefined,
        stage: stageFilter || undefined,
      });
      setScripts(result.scripts ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement des argumentaires impossible.');
    } finally {
      setLoading(false);
    }
  }, [languageFilter, kindFilter, stageFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  // La recherche porte sur titre, corps et objection : trois façons de
  // retrouver un texte quand on ne se souvient plus de son titre exact.
  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return scripts;
    return scripts.filter((script) =>
      [script.title, script.body, script.objection ?? '', script.stage ?? '']
        .some((value) => value.toLowerCase().includes(needle)),
    );
  }, [scripts, search]);

  const languages = useMemo(() => {
    const values = new Set<string>(SCRIPT_LANGUAGES.map((language) => language.value));
    for (const script of scripts) values.add(script.language);
    return [...values].sort();
  }, [scripts]);

  const activeCount = scripts.filter((script) => script.active !== false).length;

  const toggleActive = async (script: ScriptRow) => {
    setTogglingId(script.id);
    try {
      const updated = await api.scripts.update(script.id, { active: script.active === false });
      setScripts((current) => current.map((row) => (row.id === script.id ? { ...row, ...updated } : row)));
      toast(updated.active ? 'Argumentaire réactivé' : 'Argumentaire désactivé', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Bascule impossible', 'error');
    } finally {
      setTogglingId(null);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setFormOpen(true);
  };

  const openEdit = (script: ScriptRow) => {
    setEditing(script);
    setFormOpen(true);
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.scripts.remove(deleteTarget.id);
      setScripts((current) => current.filter((row) => row.id !== deleteTarget.id));
      toast('Argumentaire supprimé', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Suppression impossible', 'error');
      throw err;
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <FileText className="h-6 w-6 text-primary" /> Argumentaires
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Bibliothèque commune : ouvertures, relances, prises de RDV et réponses aux objections.
            {' '}
            <span className="tabular-nums">{activeCount}</span> actif{activeCount > 1 ? 's' : ''} sur{' '}
            <span className="tabular-nums">{scripts.length}</span>.
          </p>
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            <span className="ml-2 hidden sm:inline">Actualiser</span>
          </Button>
          <Button type="button" onClick={openCreate}>
            <Plus className="h-4 w-4" />
            <span className="ml-2">Nouveau script</span>
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader className="gap-3 border-b bg-muted/20 p-4">
          <CardTitle className="text-base">Filtres</CardTitle>
          <CardDescription>
            Langue, type et stade sont appliqués par le serveur. La recherche porte sur le titre,
            le texte et l’objection.
          </CardDescription>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1.5">
              <label htmlFor="filter-language" className="text-xs font-medium">Langue</label>
              <Select
                id="filter-language"
                value={languageFilter}
                onChange={(event) => setLanguageFilter(event.target.value)}
              >
                <option value={ALL}>Toutes</option>
                {languages.map((language) => (
                  <option key={language} value={language}>{language.toUpperCase()}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="filter-kind" className="text-xs font-medium">Type</label>
              <Select
                id="filter-kind"
                value={kindFilter}
                onChange={(event) => setKindFilter(event.target.value)}
              >
                <option value={ALL}>Tous</option>
                {SCRIPT_KINDS.map((kind) => (
                  <option key={kind} value={kind}>{SCRIPT_KIND_LABELS[kind]}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="filter-stage" className="text-xs font-medium">Stade</label>
              <Select
                id="filter-stage"
                value={stageFilter}
                onChange={(event) => setStageFilter(event.target.value)}
              >
                <option value={ALL}>Tous</option>
                {Object.entries(STAGES).map(([value, meta]) => (
                  <option key={value} value={value}>{meta.label}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="filter-search" className="text-xs font-medium">Recherche</label>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="filter-search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Titre, texte, objection…"
                  className="pl-8"
                />
              </div>
            </div>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          {loading && (
            <div className="space-y-2 p-4" aria-busy="true">
              {[0, 1, 2].map((index) => <Skeleton key={index} className="h-20 w-full" />)}
            </div>
          )}

          {!loading && error && (
            <div className="flex items-start gap-2 p-4 text-sm text-destructive">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <p>{error}</p>
                <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void load()}>
                  Réessayer
                </Button>
              </div>
            </div>
          )}

          {!loading && !error && visible.length === 0 && (
            <p className="p-6 text-center text-sm text-muted-foreground">
              Aucun argumentaire ne correspond à ces filtres.
            </p>
          )}

          {!loading && !error && visible.length > 0 && (
            <ul className="divide-y">
              {visible.map((script) => {
                const isActive = script.active !== false;
                return (
                  <li key={script.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium">{script.title}</span>
                        {!isActive && <Badge variant="outline">Inactif</Badge>}
                        <Badge variant="secondary">{script.language.toUpperCase()}</Badge>
                        <Badge variant="info">{kindLabel(script.kind)}</Badge>
                        <Badge variant="outline">{stageLabel(script.stage)}</Badge>
                        {script.objection && (
                          <Badge variant="warning">{objectionLabel(script.objection)}</Badge>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-sm text-muted-foreground">
                        {script.body}
                      </p>
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        Position {script.position}
                        {script.updatedAt ? ` · modifié le ${new Date(script.updatedAt).toLocaleDateString('fr-CH')}` : ''}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={isActive}
                        aria-label={isActive ? 'Désactiver l’argumentaire' : 'Réactiver l’argumentaire'}
                        disabled={togglingId === script.id}
                        onClick={() => void toggleActive(script)}
                        className={
                          isActive
                            ? 'relative inline-flex h-6 w-11 items-center rounded-full bg-primary transition-colors disabled:opacity-50'
                            : 'relative inline-flex h-6 w-11 items-center rounded-full bg-muted transition-colors disabled:opacity-50'
                        }
                      >
                        <span
                          className={
                            isActive
                              ? 'inline-block h-5 w-5 translate-x-5 rounded-full bg-background shadow transition-transform'
                              : 'inline-block h-5 w-5 translate-x-0.5 rounded-full bg-background shadow transition-transform'
                          }
                        />
                        <span className="sr-only">{isActive ? 'Actif' : 'Inactif'}</span>
                      </button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Modifier ${script.title}`}
                        onClick={() => openEdit(script)}
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        aria-label={`Supprimer ${script.title}`}
                        onClick={() => setDeleteTarget(script)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {formOpen && (
        <ScriptFormDialog
          initial={editing}
          onClose={() => setFormOpen(false)}
          onSaved={() => void load()}
        />
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Supprimer cet argumentaire ?"
        description={
          deleteTarget
            ? `« ${deleteTarget.title} » sera définitivement supprimé. Préférez le désactiver s’il doit être réutilisé plus tard.`
            : undefined
        }
        confirmLabel="Supprimer"
        destructive
        onConfirm={confirmDelete}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
