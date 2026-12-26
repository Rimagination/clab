import { useEffect, useMemo, useState } from 'react';
import { Check, Monitor, Search, Server } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { useTranslation } from '../i18n';
import { useFleet } from '../fleet';
import { organize, remoteSections, useOrganizer } from '../sessionOrganizer';
import { refKey, type OrganizerAction, type SessionRef } from '../../shared/session-organizer';
import { systemSessionIds } from '../../shared/starter-group';
import type { Session, RegisteredAgent } from '../types';
import { useOverflowY } from '../hooks/useOverflowY';
import { FeatureDialog } from './FeatureDialog';
import { EnumSelect, type EnumSelectOption } from './EnumSelect';

type OrganizerStart = { session?: string; section?: string; archived?: boolean };
type OrganizerProps = { sessions: Session[]; getAgent: (id: string | undefined) => RegisteredAgent | undefined };

// Keep selections when the responsive layout unmounts the conversation sidebar.
export function OrganizerHost({ sessions, getAgent }: OrganizerProps) {
  const [start, setStart] = useState<OrganizerStart>();
  useEffect(() => {
    const open = (event: Event) => setStart((event as CustomEvent<OrganizerStart>).detail);
    window.addEventListener('clab:organize', open);
    return () => window.removeEventListener('clab:organize', open);
  }, []);
  if (!start) return null;
  const archived = start.archived ?? !!sessions.find(s => s.id === start.session)?.archivedAt;
  return <OrganizerDialog initial={start} archived={archived} sessions={sessions} getAgent={getAgent}
    onClose={() => setStart(undefined)} />;
}
type Entry = SessionRef & { title: string; machine: string; project?: string | null; group?: string; agent: string };
type Action = OrganizerAction | 'remove';

function wakeTime(choice: string, custom: string) {
  if (choice === 'custom') return Date.parse(custom);
  const when = new Date();
  if (choice === 'hour') return when.getTime() + 3_600_000;
  when.setDate(when.getDate() + (choice === 'week' ? 7 : 1));
  if (choice === 'tomorrow') when.setHours(9, 0, 0, 0);
  return when.getTime();
}

function OrganizerDialog({ initial, archived, sessions, getAgent, onClose }: OrganizerProps & {
  initial: OrganizerStart; archived: boolean; onClose: () => void;
}) {
  const { t, locale } = useTranslation();
  const { hosts } = useFleet();
  const status = useOrganizer();
  const { ref, overflowing } = useOverflowY<HTMLDivElement>();
  const remote = useMemo(() => remoteSections(status), [status]);
  const meta = useMemo(() => new Map(status?.items.map(row => [row.id, row])), [status]);
  const entries = useMemo(() => {
    const items: Entry[] = sessions.filter(s => !s.isLocal && !!s.archivedAt === archived).map(s => ({
      host: 'local', id: s.id, title: s.title || t('organize.untitled'), group: s.sidebarSection,
      project: s.cwd, machine: t('organize.thisDevice'), agent: getAgent(s.agentId)?.name || s.agentId || '',
    }));
    for (const host of hosts) for (const s of host.data?.sessions ?? []) {
      if (s.archived !== archived) continue;
      const key = { host: host.id, id: s.id };
      items.push({ ...key, title: s.title || t('organize.untitled'), group: remote.get(refKey(key)),
        project: s.cwd, agent: s.agents.join(', '), machine: host.name });
    }
    return items;
  }, [sessions, hosts, archived, remote, getAgent, t]);
  const sections = [...new Set([...sessions.flatMap(s => s.sidebarSection ? [s.sidebarSection] : []), ...remote.values()])].sort();
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState(initial.section ? 'group/' + initial.section : '');
  const [selected, setSelected] = useState(() => new Set(entries.filter(row =>
    initial.session ? row.host === 'local' && initial.session === row.id : initial.section && row.group === initial.section).map(refKey)));
  const [mode, setMode] = useState<Action>(initial.section ? 'rename' : archived ? 'restore'
    : initial.session && meta.get(initial.session)?.stage ? 'wake' : 'move');
  const [destination, setDestination] = useState('');
  const [name, setName] = useState(initial.section ?? '');
  const [time, setTime] = useState('tomorrow');
  const [custom, setCustom] = useState('');
  const [limit, setLimit] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const matches = entries.filter(row => (!group || (group === 'none' ? !row.group : row.group === group.slice(6))) &&
    [row.machine, row.title, row.group, row.agent, row.project].some(s => s?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())));
  const chosen = entries.filter(row => selected.has(refKey(row)));
  const anyRemote = chosen.some(row => row.host !== 'local');
  const localOnly = anyRemote || chosen.some(row => systemSessionIds.has(row.id));
  const actions: EnumSelectOption<Action>[] = [
    { value: 'move', label: t('organize.move') }, { value: 'remove', label: t('organize.remove') },
  ];
  if (archived) actions.push({ value: 'restore', label: t('organize.restore'), disabled: anyRemote });
  else actions.push(
    { value: 'later', label: t('organize.snooze'), disabled: localOnly },
    { value: 'done', label: t('organize.settle'), disabled: localOnly },
    { value: 'wake', label: t('organize.wake'), disabled: localOnly },
    { value: 'archive', label: t('organize.archive'), disabled: localOnly },
  );
  actions.push({ value: 'exempt', label: t('organize.exempt'), disabled: anyRemote },
    { value: 'include', label: t('organize.include'), disabled: anyRemote });
  if (initial.section) actions.push({ value: 'rename', label: t('organize.rename') },
    { value: 'dissolve', label: t('organize.dissolve') });
  const action = actions.find(option => option.value === mode && !option.disabled)?.value ?? 'move';
  const whole = action === 'rename' || action === 'dissolve';
  const stale = !whole && selected.size !== chosen.length;
  const tooMany = !whole && selected.size > 500;
  const needsName = action === 'rename' || (action === 'move' && !destination);
  const disabled = busy || stale || tooMany || (!whole && !chosen.length) ||
    (needsName && (!name.trim() || name.trim() === initial.section)) ||
    (action === 'later' && !(wakeTime(time, custom) > Date.now()));
  const hint = action === 'later' ? t('organize.snoozeHint') : action === 'done' ? t('organize.settleHint')
    : action === 'rename' ? t('organize.renameHint') : action === 'dissolve' ? t('organize.dissolveHint')
    : action === 'archive' ? t('organize.archiveHint') : action === 'restore' ? t('organize.restoreHint')
    : anyRemote ? t('organize.localOnly') : localOnly ? t('organize.system') : '';
  async function submit() {
    if (disabled) return;
    setBusy(true); setError('');
    try {
      await organize({ action: action === 'remove' ? 'move' : action, from: initial.section,
        section: action === 'remove' ? '' : needsName ? name.trim() : destination,
        refs: whole ? undefined : chosen.map(({ host, id }) => ({ host, id })),
        due: action === 'later' ? wakeTime(time, custom) : undefined });
      void MessagePlugin.success(t('organize.complete'));
      onClose();
    } catch (error) {
      setError(locale === 'en' ? t('organize.failed') : (error as Error).message);
    } finally { setBusy(false); }
  }
  return <FeatureDialog title={initial.section || t('organize.title')} subtitle={t('organize.subtitle')}
    width={640} height={600} onClose={onClose} anchor="data-organizer">
    <div className="flex flex-wrap items-center gap-2 px-5 pt-3">
      <label className="tc-input flex h-8 min-w-36 flex-1 items-center gap-2 px-2">
        <Search size={14} aria-hidden="true" />
        <input className="w-full min-w-0 bg-transparent text-body" value={query} onChange={e => setQuery(e.target.value)}
          placeholder={t('organize.search')} aria-label={t('organize.search')} />
      </label>
      <div className="max-w-44">
        <EnumSelect label={t('organize.all')} size="field" value={group} disabled={whole} onChange={setGroup}
          options={[{ value: '', label: t('organize.all') }, { value: 'none', label: t('organize.ungrouped') },
            ...sections.map(name => ({ value: 'group/' + name, label: name }))]} />
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-2 px-5 pt-2 text-caption">
      <span className="mr-auto text-[var(--td-text-color-secondary)]">{t('organize.selected', { count: selected.size })}</span>
      {!whole && <>
        <button type="button" className="tc-btn-secondary" disabled={!matches.length || busy}
          onClick={() => setSelected(new Set(matches.map(refKey)))}>{t('organize.selectAll')}</button>
        <button type="button" className="tc-btn-secondary" disabled={!selected.size || busy}
          onClick={() => setSelected(new Set())}>{t('organize.clear')}</button>
      </>}
    </div>
    <div className="clab-feature-body tc-scroll-fade flex-1" ref={ref} data-fade={overflowing ? '1' : undefined}>
      {!matches.length && <p className="tc-hint">{t('organize.empty')}</p>}
      {matches.slice(0, limit).map(row => {
        const key = refKey(row);
        const local = row.host === 'local';
        const Device = local ? Monitor : Server;
        const checked = selected.has(key);
        const state = local && meta.get(row.id);
        const project = row.project?.split(/[\\/]/).filter(Boolean).at(-1);
        return <button key={key} type="button" role="checkbox" aria-checked={checked} disabled={busy || whole}
          data-organizer-id={row.id} data-organizer-host={row.host} title={row.project || row.title}
          className={`mb-0.5 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--tc-fill-hover)] ${checked ? 'bg-[var(--tc-fill-selected)]' : ''}`}
          onClick={() => setSelected(previous => {
            const next = new Set(previous);
            if (next.has(key)) next.delete(key); else next.add(key);
            return next;
          })}>
          <span className="grid size-4 shrink-0 place-items-center rounded border border-[var(--td-text-color-placeholder)]">
            {checked && <Check size={14} aria-hidden="true" />}</span>
          <span className="grid min-w-0 flex-1 gap-0.5">
            <span className="truncate text-body">{row.title}</span>
            <span className="flex min-w-0 items-center gap-1 text-caption text-[var(--td-text-color-secondary)]">
              <Device size={14} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{[row.machine, project, row.agent].filter(Boolean).join('  ')}</span>
            </span>
          </span>
          <span className="max-w-[32%] truncate text-caption text-[var(--td-text-color-secondary)]">
            {[state && state.exempt && t('organize.kept'), state && state.stage && t(state.stage === 'done' ? 'organize.done' : 'organize.later'),
              row.group].filter(Boolean).join('  ')}
          </span>
        </button>;
      })}
      {matches.length > limit && <button type="button" className="tc-btn-secondary"
        onClick={() => setLimit(limit + 100)}>{t('organize.more')}</button>}
    </div>
    <div className="clab-feature-footer flex-wrap">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <EnumSelect label={t('organize.action')} size="field" value={action} onChange={next => { setMode(next); setError(''); }} options={actions} />
        {action === 'move' && !!sections.length && <div className="max-w-44">
          <EnumSelect label={t('organize.section')} size="field" value={destination} onChange={setDestination}
            options={[{ value: '', label: t('organize.newSection') }, ...sections.map(x => ({ value: x, label: x }))]} />
        </div>}
        {needsName && <input type="text" maxLength={40} value={name} onChange={e => setName(e.target.value)}
          className="tc-input h-8 min-w-32 flex-1 px-2 text-body" aria-label={t('organize.sectionName')}
          placeholder={t('organize.sectionName')} onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
          }} />}
        {action === 'later' && <>
          <EnumSelect label={t('organize.when')} size="field" value={time} onChange={setTime}
            options={(['hour','tomorrow','week','custom'] as const).map(v => ({ value: v, label: t(`organize.${v}`) }))} />
          {time === 'custom' && <input className="tc-input h-8 min-w-0 px-2 text-body" type="datetime-local"
            value={custom} aria-label={t('organize.custom')} onChange={e => setCustom(e.target.value)} />}
        </>}
      </div>
      <button type="button" className="tc-btn-brand" disabled={disabled} onClick={() => void submit()}>{t('organize.apply')}</button>
      {(hint || error || stale || tooMany) && <p role="status" className="clab-feature-status w-full">
        {error || (stale ? t('organize.unavailable') : tooMany ? t('organize.limit') : hint)}
      </p>}
    </div>
  </FeatureDialog>;
}

