import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, Folder, Search } from 'lucide-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { dirName, hasNativeDialogs, pickDirectory } from '../workspace';

type ProjectChoice = { path: string; name: string };

export function GroupWorkspaceSetting({ cwd, onSave, children }: {
  cwd?: string;
  onSave: (path: string) => Promise<void>;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(cwd ?? '');
  const [projects, setProjects] = useState<ProjectChoice[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [listError, setListError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pickerId = useId();
  const pickerButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const filter = query.trim().toLowerCase();
  const matches = pickerOpen ? projects.filter(project => !filter ||
    `${project.name} ${project.path}`.toLowerCase().includes(filter)) : [];

  useEffect(() => { if (pickerOpen) search.current?.focus({ preventScroll: true }); }, [pickerOpen]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setListError(false);
    setLoadingProjects(true);
    void api.get('/api/projects', { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const { projects } = await response.json();
      if (!controller.signal.aborted) setProjects(projects ?? []);
    }).catch(() => { if (!controller.signal.aborted) setListError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoadingProjects(false); });
    return () => controller.abort();
  }, [open]);

  function closePicker() {
    setPickerOpen(false);
    pickerButton.current?.focus({ preventScroll: true });
  }

  function selectProject(path: string) {
    setDraft(path);
    setError('');
    closePicker();
  }

  async function save() {
    const path = draft.trim();
    if (path && !/^(?:[a-z]:[\\/]|\/|\\\\[^\\]+\\[^\\]+)/i.test(path)) {
      setError(t('groupWorkspace.pathRequired'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSave(path);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('groupWorkspace.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return <div>
    <button type="button" className="group-setting-row" aria-expanded={open} disabled={busy}
      onClick={() => { setDraft(cwd ?? ''); setError(''); setPickerOpen(false); setQuery(''); setOpen(!open); }}>
      <Folder size={16} aria-hidden="true" /><span>{t('groupWorkspace.title')}</span>
      <small className="max-w-[48%] truncate" title={cwd}>{cwd ? dirName(cwd) || cwd : t('groupWorkspace.unassigned')}</small>
      <ChevronRight size={14} aria-hidden="true" className="group-setting-chevron" />
    </button>
    {open && <form className="group-setting-content group-workspace-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="flex items-end gap-2">
        <label className="block min-w-0 flex-1">{t('groupWorkspace.hostFolder')}
          <input className="tc-input mt-1 block h-8 w-full min-w-0 px-2" value={draft} title={draft} placeholder={t('groupWorkspace.pathPlaceholder')}
            disabled={busy} onChange={event => { setDraft(event.target.value); setError(''); }} />
        </label>
        {hasNativeDialogs() && <button type="button" className="tc-btn-secondary" disabled={busy}
          onClick={async () => { const path = await pickDirectory(); if (path) { setDraft(path); setError(''); } }}>{t('groupWorkspace.browse')}</button>}
      </div>
      <button ref={pickerButton} type="button" className="group-workspace-picker-button" disabled={busy}
        aria-expanded={pickerOpen} aria-controls={pickerId} onClick={() => { setQuery(''); setPickerOpen(!pickerOpen); }}>
        <ChevronRight size={14} aria-hidden="true" />{t('groupWorkspace.chooseProject')}
      </button>
      {pickerOpen && <div id={pickerId} className="group-workspace-picker" onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePicker(); }
      }}>
        <div className="group-workspace-search">
          <Search size={14} aria-hidden="true" />
          <input ref={search} type="search" value={query} onChange={event => setQuery(event.currentTarget.value)}
            aria-label={t('groupWorkspace.searchProjects')} placeholder={t('groupWorkspace.searchProjects')} onKeyDown={event => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              if (matches.length === 1) selectProject(matches[0].path);
            }} />
        </div>
        {listError ? <p role="status">{t('groupWorkspace.unavailable')}</p>
          : loadingProjects && projects.length === 0 ? <p role="status">{t('chat.actions.loadingProjects')}</p>
          : matches.length === 0 ? <p role="status">{filter ? t('groupWorkspace.noMatch') : t('groupWorkspace.noProjects')}</p>
          : <ul className="group-worktree-list" aria-label={t('groupWorkspace.existingProjects')}>
            {matches.map(project => <li key={project.path} className="min-w-0">
              <button type="button" aria-pressed={project.path === draft} title={project.path} onClick={() => selectProject(project.path)}>
                <span>
                  <strong className="block truncate">{project.name}</strong>
                  <small>{project.path}</small>
                </span>
                {project.path === draft && <Check size={14} aria-hidden="true" className="shrink-0" />}
              </button>
            </li>)}
          </ul>}
      </div>}
      {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
      <div className="flex justify-end">
        <button type="submit" className="tc-btn-brand" disabled={busy || draft.trim() === (cwd ?? '')}>
          {busy ? t('groupWorkspace.saving') : !draft.trim() && cwd ? t('groupWorkspace.unlink') : t('groupWorkspace.save')}
        </button>
      </div>
    </form>}
    {open && children}
  </div>;
}
