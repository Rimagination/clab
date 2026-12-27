import { useMemo, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { conversationAgent, matchesConversationProject } from '../../shared/conversation-agent';
import { refKey } from '../../shared/session-organizer';
import type { ConversationScope } from './ConversationFilters';
import { openWorkspace, refreshFleet, useFleet, type WorkspaceHost } from '../fleet';
import { ConversationHoverRow } from './ConversationHoverRow';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';
import { CompactButton } from './CompactButton';

export function useFleetList(query: string, scope: ConversationScope, archived: boolean, localOnly: boolean, memberships: Map<string, string>) {
  const { hosts } = useFleet();
  const [filter, setFilter] = useState('');
  const machine = localOnly ? 'local' : hosts.some(h => h.id === filter) || filter === 'local' ? filter : '';
  const groups = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    return hosts.filter(host => !machine || host.id === machine).map(host => {
      const names = new Map(host.data?.agents.map(a => [a.id, a.name]));
      const waiting = new Set(host.data?.approvals.map(a => a.sessionId));
      const pending = new Set(host.data?.notices.filter(n => !n.resolved).map(n => n.sessionId));
      const rows = (host.data?.sessions ?? []).filter(s => s.archived === archived &&
        matchesConversationProject(scope.project, s.cwd ?? undefined) &&
        (!scope.agent || s.agents.some(agent => conversationAgent(agent) === scope.agent)))
        .map(s => ({ ...s, agent: s.agents.map(id => names.get(id) || id).join(', '),
          priority: waiting.has(s.id) ? 0 : pending.has(s.id) ? 1 : s.running ? 2 : 3 }))
        .filter(s => [host.name, s.agent, s.title, s.cwd, memberships.get(refKey({ host: host.id, id: s.id })), ...s.agents]
          .some(v => v?.toLocaleLowerCase().includes(keyword)))
        .sort((a, b) => a.priority - b.priority);
      return { host, rows };
    });
  }, [query, scope, archived, machine, hosts, memberships]);
  return { hosts, machine, setFilter, groups, local: !machine || machine === 'local',
    matches: groups.some(group => group.rows.length > 0 || group.host.error || !group.host.data) };
}

type HostList = ReturnType<typeof useFleetList>;

export function FleetFilter({ list }: { list: HostList }) {
  const { locale } = useTranslation();
  const en = locale === 'en';
  const refresh = en ? 'Refresh workspaces' : '刷新工作区';
  if (!list.hosts.length) return null;
  return <div className="flex shrink-0 items-center gap-1 px-3 pb-1" data-fleet-filter>
    <div className="min-w-0 flex-1">
      <EnumSelect size="field" label={en ? 'Device' : '机器'} value={list.machine} onChange={list.setFilter}
        options={[{ value: '', label: en ? 'All devices' : '全部机器' }, { value: 'local', label: en ? 'This device' : '本机' },
          ...list.hosts.map(h => ({ value: h.id, label: h.name }))]} />
    </div>
    <button type="button" className="tc-icon-btn size-8" title={refresh} aria-label={refresh}
      onClick={refreshFleet}><RefreshCw size={14} /></button>
  </div>;
}

export function FleetSessions({ list }: { list: HostList }) {
  const { showDialog } = useFleet();
  const { locale } = useTranslation();
  const en = locale === 'en';
  const [pages, setPages] = useState<Record<string, number>>({});
  const states = en ? ['Approval', 'Inbox', 'Running'] : ['待审批', '待办', '运行中'];
  return <>{list.groups.map(({ host, rows }) => {
    if (!rows.length && host.data) return null;
    const limit = pages[host.id] ?? (list.machine ? 30 : 4);
    return <section key={host.id} data-fleet-host={host.id}>
      <h2 className="tc-task-section truncate" title={host.name}>{host.name}</h2>
      {!host.data && <p className="px-2.5 py-1 text-caption text-[var(--td-text-color-secondary)]" role="status">
        {host.error ? en ? 'Workspace unavailable. Reconnect or update Clab.' : host.error : en ? 'Loading…' : '正在同步…'}</p>}
      {rows.slice(0, limit).map(s => <ConversationHoverRow key={s.id} className="tc-list-item flex min-w-0 items-center gap-1 px-2 py-1"
        preview={{ title: s.title, updated: s.updated, host: host.name, cwd: s.cwd, text: [states[s.priority], s.agent].filter(Boolean).join('  ') }}
        data-fleet-session={s.id}>
        <button type="button" onClick={() => void openWorkspace(host, { sessionId: s.id })} className="grid min-w-0 flex-1 gap-0.5 py-1 text-left">
          <span className="flex min-w-0 items-center gap-1 text-body"><span className="truncate">{s.title}</span>
            <ExternalLink className="shrink-0" size={14} aria-hidden="true" /></span>
          <span className="truncate text-caption text-[var(--td-text-color-secondary)]">
            {[states[s.priority], s.agent, s.cwd].filter(Boolean).join('  ') || host.name}</span>
        </button>
        {!s.archived && <CompactButton data-preview-ignore="" variant="text" theme="default" disabled={s.running}
          onClick={() => showDialog({ kind: 'transfer', hostId: host.id, sessionId: s.id })}>
          {en ? 'Move' : '迁移'}</CompactButton>}
      </ConversationHoverRow>)}
      {rows.length > limit && <CompactButton theme="default" variant="text" onClick={() => setPages({ ...pages, [host.id]: limit + 30 })}>
        {en ? 'Show more' : '显示更多'} ({rows.length - limit})</CompactButton>}
    </section>;
  })}</>;
}

export function remoteContacts(hosts: WorkspaceHost[], search: string) {
  const keyword = search.trim().toLocaleLowerCase();
  return hosts.flatMap(host => {
    const agents = host.data?.agents.filter(agent => [host.name, agent.id, agent.name].some(
      text => text.toLocaleLowerCase().includes(keyword))) ?? [];
    return agents.length ? [{ host, agents }] : [];
  });
}

export function FleetContacts({ groups }: { groups: ReturnType<typeof remoteContacts> }) {
  const { locale } = useTranslation();
  const { showDialog } = useFleet();
  return <>{groups.map(({ host, agents }) => <section key={host.id} data-fleet-contacts={host.id}>
    <h2 className="tc-task-section truncate" title={host.name}>{host.name}</h2>
    {agents.map(a => <div className="tc-list-item flex items-center gap-2 px-2.5 py-1.5" key={a.id}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-1 py-1 text-body" title={a.name}
        onClick={() => void openWorkspace(host, { agentId: a.id })}>
        <span className="truncate">{a.name}</span><ExternalLink className="shrink-0" size={14} aria-hidden="true" />
      </button>
      <CompactButton theme="default" variant="outline" onClick={() => showDialog({ kind: 'dispatch', hostId: host.id, agentId: a.id })}>
        {locale === 'en' ? 'Dispatch' : '派发任务'}</CompactButton>
    </div>)}
  </section>)}</>;
}

