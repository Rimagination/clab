import { AnswerChoices } from './AnswerChoices';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PullRequestWatchItem } from '../../shared/pull-request-watch';
import type { RemoteScheduleInbox, ScheduleAttention } from '../../shared/schedule';
import { ArrowUpRight } from 'lucide-react';
import type { ResearchAttentionItem } from '../../shared/research-queue';
import type { AssistantTask } from '../../shared/assistant-tasks';
import { ASSISTANT_SESSION_ID, isAssistantChat } from '../../shared/assistant-session';
import type { InboxRecord, WorkNotice } from '../../shared/workbench';
import type { FleetNotice } from '../../shared/fleet';
import { openWorkspace, fleetRequest, refreshFleet, useFleet, type WorkspaceHost } from '../fleet';
import type { PermissionRequest } from '../types';
import { api } from '../api';
import { playSound } from '../sounds';
import { useTranslation } from '../i18n';
import { type PendingPermission, answer, getSnapshot, push, remove, rememberClosedPermissions, usePermissionSnapshot } from '../permissions/permissionStore';
import { PermissionCard } from './PermissionCard';
import { changeLabels, markWatchRead, useWatches } from './PullRequestWatch';
import { ScheduleAttentionDetail, useRemoteScheduleAttention } from './ScheduleAttention';

type LocalNotice = WorkNotice | (Omit<WorkNotice, 'kind'> & { kind: 'personal' | 'external' });
type InboxNotice = LocalNotice | FleetNotice;

export function useWorkInbox(open: boolean, decisions?: ResearchAttentionItem[], visibleChatId?: string) {
  const [records, setRecords] = useState<InboxRecord[]>();
  const { hosts: workspaces } = useFleet();
  const [notices, setNotices] = useState<LocalNotice[]>([]);
  const [local, setLocal] = useState<ScheduleAttention[]>([]);
  const [offline, setOffline] = useState(false);
  const { locale } = useTranslation();
  const remote = useRemoteScheduleAttention(open);
  const { items: watches } = useWatches();
  const { items: permissions } = usePermissionSnapshot();
  const recovered = useRef(new Set<string>());
  const closed = useRef(new Set<string>());
  const lastCompletion = useRef(Date.now());
  const lastAttention = useRef(Date.now());
  const current = useRef<AbortController>();
  const refresh = useCallback(async () => {
    current.current?.abort();
    const request = current.current = new AbortController();
    const options = { signal: request.signal, cache: 'no-store' } as const;
    try {
      const result = await api.get('/api/workbench/inbox', options);
      if (!result.ok) throw new Error();
      const data = await result.json();
      if (!Array.isArray(data.items) || !Array.isArray(data.approvals)) throw new Error();
      if (request.signal.aborted) return;
      setOffline(false);
      setNotices(data.items);
      setRecords(data.history ?? []);
      const completedAt = data.lastWorkflowCompletedAt;
      if (Number.isFinite(completedAt) && completedAt > lastCompletion.current) {
        lastCompletion.current = completedAt;
        if (Date.now() - completedAt < 30_000) playSound('complete');
      }
      const incoming = new Set<string>();
      for (const approval of data.approvals as PermissionRequest[]) {
        if (closed.current.has(approval.requestId)) continue;
        incoming.add(approval.requestId);
        if (getSnapshot().recent.some(item => item.requestId === approval.requestId)) continue;
        if (!getSnapshot().items.some(item => item.request.requestId === approval.requestId)) {
          recovered.current.add(approval.requestId);
          push(approval, 'single', approval.timestamp);
        }
      }
      // Never remove an approval owned by a foreground stream on a stale poll.
      for (const id of recovered.current) if (!incoming.has(id)) {
        recovered.current.delete(id);
        remove(id);
      }
    } catch { if (!request.signal.aborted) setOffline(true); }
    try {
      const result = await api.get('/api/schedules/attention', options);
      if (!result.ok) return;
      const data = await result.json();
      if (!request.signal.aborted && Array.isArray(data.items)) setLocal(data.items);
    } catch { /* Keep the previous local schedule snapshot while reconnecting. */ }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, open ? 5000 : 20000);
    const update = () => void refresh();
    window.addEventListener('focus', update);
    window.addEventListener('clab:attention-changed', update);
    return () => {
      clearInterval(timer);
      current.current?.abort();
      window.removeEventListener('focus', update);
      window.removeEventListener('clab:attention-changed', update);
    };
  }, [open, refresh]);
  // A different device can finish a request still displayed by a live SSE
  // stream. Only a positive host receipt may remove that card.
  const waiting = permissions.some(item => item.state !== 'stale');
  useEffect(() => {
    if (!waiting && !open) return;
    const abort = new AbortController();
    let version = -1;
    let timer: number;
    const check = async () => {
      try {
        if (document.hidden) return;
        const response = await api.get('/api/workbench/approval-changes?version=' + version,
          { cache: 'no-store', signal: abort.signal });
        if (!response.ok || response.status === 204) return;
        const data = await response.json();
        if (abort.signal.aborted || !Array.isArray(data.closed)) return;
        closed.current = new Set(data.closed);
        rememberClosedPermissions(closed.current);
        for (const id of closed.current) recovered.current.delete(id);
        if (version !== -1 && open) void refresh();
        version = data.version;
      } catch { /* Retain current approvals when the host cannot confirm. */ }
      finally { if (!abort.signal.aborted) timer = window.setTimeout(check, 1100); }
    };
    void check();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [waiting, open, refresh]);
  const { hosts, pending, history, visibleWatches } = useMemo(() => {
    const hosts = [{ hostId: '', hostName: locale === 'en' ? 'This device' : '本机', items: local }, ...remote.hosts];
    const rows: InboxRow[] = [];
    const saved = new Map(records?.map(record => [record.id, record]));
    const add = (row: InboxRow) => {
      const record = saved.get(row.id);
      saved.delete(row.id);
      if (record?.state === 'deleted') return;
      if (record) {
        row.at = record.at;
        if (!row.done && record.state === 'ignored') row.ignored = true;
        row.done = true;
      }
      rows.push(row);
    };
    const addApproval = (item: PendingPermission, host?: WorkspaceHost) => {
      const { request, sessionId } = item;
      add({ type: 'approval', item, host, title: host?.data?.sessions.find(s => s.id === sessionId)?.title || request.toolName,
        id: eventId('approval', host?.id, sessionId, request.requestId), at: item.receivedAt });
    };
    const addNotice = (item: InboxNotice, host?: WorkspaceHost) => {
      add({ type: 'notice', item, host, title: item.title, id: eventId(item.kind, host?.id, item.sessionId, item.id),
        at: Date.parse(item.at ?? '') || 0, done: item.resolved });
    };
    for (const item of permissions) if (item.state !== 'stale') addApproval(item);
    for (const item of notices) addNotice(item);
    for (const host of workspaces) {
      for (const request of host.data?.approvals ?? []) {
        addApproval({ request, sessionId: request.sessionId, receivedAt: request.timestamp,
          source: 'single', state: 'pending', expiresAt: request.expiresAt }, host);
      }
      for (const item of host.data?.notices ?? []) addNotice(item, host);
    }
    for (const item of watches ?? []) if (item.notificationId) {
      add({ type: 'pr', item, title: item.repository + ' #' + item.number, at: 0, id: watchKey(item) });
    }
    for (const host of hosts) for (const item of host.items) {
      const { run } = item;
      if (run.status !== 'ok' && run.status !== 'error') continue;
      add({ type: 'schedule', item, machine: host, title: item.title || item.sessionTitle,
        id: eventId('schedule', host.hostId, item.taskId, run.id), done: run.status === 'ok',
        at: run.finishedAt ?? run.startedAt });
    }
    for (const item of decisions ?? []) {
      const { decision } = item;
      add({ type: 'research', item, title: decision.question, done: !!decision.answer,
        id: eventId(item.source || 'research', '', item.sessionId, decision.id),
        at: Date.parse(decision.answer?.at ?? decision.requestedAt) || 0 });
    }
    // Questions, approvals and PR notifications disappear from their source once handled.
    for (const record of saved.values()) if (record.state !== 'deleted') {
      rows.push({ type: 'record', kind: recordedKind(record.id), id: record.id, at: record.at, title: record.title || '',
        done: true, ignored: record.state === 'ignored' });
    }
    // A local failure already has recovery actions in the open chat. Keep it
    // pending elsewhere, without acknowledging it or hiding real decisions.
    const pending = rows.filter(row => !row.done && !(visibleChatId && !row.host && row.type === 'notice' &&
      row.item.sessionId === visibleChatId && (row.item.kind === 'failed' || row.item.kind === 'interrupted')))
      .sort((a, b) => b.at - a.at);
    const history = rows.filter(row => row.done).sort((a, b) => b.at - a.at);
    const hidden = new Set(records?.map(record => record.id));
    const visibleWatches = records || offline ? watches?.filter(item => !item.notificationId || !hidden.has(watchKey(item))) : undefined;
    return { hosts, pending: records || offline ? pending : [], history, visibleWatches };
  }, [local, locale, remote.hosts, permissions, decisions, notices, records, watches, workspaces, offline, visibleChatId]);

  useEffect(() => {
    // The inbox is newest first. Changing chats or restoring history must not replay old alerts.
    const next = pending.find(row => !row.host && (row.type === 'approval' || row.type === 'research' ||
      (row.type === 'notice' && ['question', 'decision', 'personal'].includes(row.item.kind))));
    if (!next || next.at <= lastAttention.current) return;
    lastAttention.current = next.at;
    // The OS already notifies the user about background approval requests.
    if (document.hasFocus() && !document.hidden && Date.now() - next.at < 30_000) playSound('attention');
  }, [pending]);

  async function update(state: InboxRecord['state'] | 'restore', ids: string[], title?: string) {
    const response = await api.post('/api/workbench/inbox/history', {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state, ids, title }),
    });
    if (!response.ok) throw new Error(locale === 'en' ? 'Could not update the inbox.' : '更新提醒失败，请重试。');
    const data = await response.json();
    current.current?.abort();
    setRecords(data.history);
  }
  return { count: pending.length, pending, history, update, ready: !!records || offline,
    hosts, workspaces, watches: visibleWatches, refresh, offline, refreshRemote: remote.refresh };
}

const eventId = (kind: string, host: string | undefined, source: string, id: string) =>
  JSON.stringify([kind, host || '', source, id]);
// Recover the event type after a transient request leaves the source. Keep prompts
// and permission payloads out of history, and translate labels at display time.
function recordedKind(id: string): InboxNotice['kind'] | 'approval' | 'pr' | 'schedule' | 'research' | 'record' {
  let kind: unknown;
  try { kind = JSON.parse(id)?.[0]; } catch { return 'record'; }
  switch (kind) {
    case 'question': case 'decision': case 'approval': case 'pr': case 'schedule':
    case 'failed': case 'interrupted': case 'queue': case 'personal': return kind;
    case 'research': case 'assistant': return 'research';
    default: return 'record';
  }
}
const watchKey = (item: PullRequestWatchItem) => eventId('pr', '', item.id, item.notificationId!);

export type InboxRow = { id: string; title: string; at: number; done?: boolean; ignored?: boolean; host?: WorkspaceHost } & (
  | { type: 'notice'; item: InboxNotice }
  | { type: 'approval'; item: PendingPermission }
  | { type: 'pr'; item: PullRequestWatchItem }
  | { type: 'schedule'; item: ScheduleAttention; machine: RemoteScheduleInbox }
  | { type: 'research'; item: ResearchAttentionItem }
  | { type: 'record'; kind: ReturnType<typeof recordedKind> }
);
export type WorkInbox = ReturnType<typeof useWorkInbox>;

export type AssistantInbox = Pick<WorkInbox, 'pending' | 'history' | 'ready'>;

/** The sidebar and the assistant toolbar receive the same requests on different refresh cycles. */
export function assistantAttention(inbox: AssistantInbox, tasks: Pick<AssistantTask, 'id' | 'waiting' | 'waitingId' | 'requestId'>[], controller:string = ASSISTANT_SESSION_ID) {
  const members = new Set([controller, ...tasks.map(task => task.id)]);
  const pending = inbox.pending.filter(row => !row.host &&
    (row.type === 'approval' || row.type === 'notice' || row.type === 'research') &&
    (members.has(row.item.sessionId) || controller === ASSISTANT_SESSION_ID && isAssistantChat(row.item.sessionId)));
  const events = new Set(pending.map(row => row.id));
  let approval = pending.some(row => row.type === 'approval');
  let question = pending.some(row => row.type === 'notice' && row.item.kind === 'question');
  if (inbox.ready) for (const task of tasks) {
    if (!task.waiting) continue;
    const id = eventId(task.waiting, '', task.id, task.waitingId ?? task.requestId ?? task.id);
    if (inbox.history.some(row => row.id === id)) continue;
    events.add(id);
    if (task.waiting === 'approval') approval = true;
    else question = true;
  }
  const blocked = pending.filter(row => row.type === 'notice' &&
    (row.item.kind === 'failed' || row.item.kind === 'interrupted')).length;
  const phase = !events.size ? undefined : approval ? 'approval' : question ? 'question' :
    blocked === events.size ? 'failed' : 'decision';
  return { pending, events, phase } as const;
}

export interface InboxActions {
  work: WorkInbox;
  onSession: (id: string, messageId?: string) => void;
  onReview: (id: string, item: PullRequestWatchItem) => Promise<void>;
  onOpen: (item: ResearchAttentionItem) => void;
}

export function WorkInboxDetail({ row, title, work, onSession, onReview, onOpen, act, busy }: InboxActions & {
  row: InboxRow;
  title: string;
  act: (task: () => Promise<void>) => void;
  busy: boolean;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const [draft, setDraft] = useState('');
  const [answering, setAnswering] = useState(false);
  const { host } = row;
  const handled = () => work.update('handled', [row.id], title);
  const openChat = (id: string, messageId?: string) => host
    ? <button type="button" className="tc-btn-secondary w-fit" onClick={() => void openWorkspace(host, { sessionId: id })}>{t('attention.openChat')}</button>
    : <button type="button" className="tc-btn-secondary" onClick={() => onSession(id, messageId)}>{t('attention.openChat')}</button>;
  async function remoteAction(action: string, body: unknown) {
    if (!host) throw new Error(t('attention.submitFailed'));
    try { await fleetRequest('hosts/' + host.id + '/' + action, body); }
    finally { refreshFleet(); }
  }
  async function post(url: string, body: object) {
    const response = await api.post(url, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || t('attention.submitFailed'));
  }
  const editor = (options: string[], maxLength: number) =>
    <AnswerChoices options={options} maxLength={maxLength} value={draft} onChange={setDraft}
      label={t('attention.answerAria')} busy={busy} />;

  if (row.type === 'record') return null;
  if (row.type === 'schedule') return <>
    <ScheduleAttentionDetail item={row.item} host={row.machine}
      onUpdate={row.machine.hostId ? work.refreshRemote : work.refresh} history={!!row.done} />
    {!row.machine.hostId && row.item.run.sessionId && <div>{openChat(row.item.run.sessionId, row.item.run.messageId)}</div>}
  </>;
  if (row.type === 'approval') {
    const item = row.item;
    const { request, sessionId } = item;
    return <>
      {!row.done && (host && !request.options?.length ? <p>{en ? 'Open on the original host to review.' : '请在原主机审批。'}</p>
        : <PermissionCard item={item} sessionLabel="" onResolve={(option, opts) => act(async () => {
          if (host) await remoteAction('approve', {
            requestId: request.requestId, sessionId, timestamp: request.timestamp, optionId: option.id, kind: option.kind,
          });
          else {
            await answer(request.requestId, option, opts);
            await work.refresh();
            if (!getSnapshot().recent.some(entry => entry.requestId === request.requestId)) return;
          }
          await handled();
        })} />)}
      {sessionId && <div>{openChat(sessionId)}</div>}
    </>;
  }
  if (row.type === 'pr') {
    const item = row.item;
    return <>
      <p>{item.changes.map(key => changeLabels[key][en ? 1 : 0]).join(en ? ', ' : '，')}</p>
      {row.done ? <div>{openChat(item.sessionId)}</div> : <div className="flex flex-wrap gap-2">
        <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => act(async () => {
          await onReview(item.sessionId, item);
          await markWatchRead(item);
          await handled();
        })}>{en ? 'Review PR' : '审查 PR'}</button>
        <button type="button" className="tc-btn-secondary" disabled={busy}
          onClick={() => act(async () => { await markWatchRead(item); await handled(); })}>{en ? 'Mark read' : '已读'}</button>
      </div>}
    </>;
  }
  if (row.type === 'research') {
    const item = row.item;
    const { decision } = item;
    const assistant = item.source === 'assistant';
    return <>
      <p className="text-secondary text-[var(--td-text-color-secondary)]">{item.sessionTitle}</p>
      <p className="whitespace-pre-wrap">{decision.reason}</p>
      {decision.answer && <p className="whitespace-pre-wrap"><strong>{t('attention.answerLabel')}</strong> {decision.answer.text}</p>}
      {assistant && !row.done && answering ? <>
        {editor(decision.options, 6000)}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="tc-btn-brand" disabled={busy || !draft.trim()} onClick={() => act(async () => {
            await post('/api/assistant/attention/' + encodeURIComponent(decision.id) + '/answer', { text: draft.trim() });
            window.dispatchEvent(new Event('clab:attention-changed'));
            onOpen(item);
          })}>{t('attention.answerAndResume')}</button>
          <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setAnswering(false)}>{t('attention.answerCancel')}</button>
        </div>
      </> : <div className="flex flex-wrap gap-2">
        {assistant && !row.done && <button type="button" className="tc-btn-brand"
          onClick={() => setAnswering(true)}>{t('attention.answerAction')}</button>}
        <button type="button" className="tc-btn-secondary" onClick={() => onOpen(item)}>
          {t(assistant || row.ignored ? 'attention.openChat' : decision.answer ? 'attention.openTask' : 'attention.openAndAnswer')}
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </div>}
    </>;
  }
  const item = row.item;
  if (item.kind === 'external') return <>
    <p>{en ? 'This session is waiting for input. Reply in the original client.' : '外部会话正在等待输入，请在原客户端处理。'}</p>
    <button type="button" className="tc-btn-secondary w-fit" onClick={() => onSession(item.sessionId)}>
      {en ? 'Sync and view' : '同步并查看原会话'}
    </button>
  </>;
  const question = !row.done && (item.kind === 'question' || item.kind === 'decision');
  const handle = async () => {
    const action = item.kind === 'decision' ? 'decision' : item.kind === 'question' ? 'questions' : 'review';
    const body = { sessionId: item.sessionId, text: draft.trim() };
    if (host) await remoteAction(action, { ...body, id: item.id });
    else {
      await post('/api/workbench/' + action + '/' + encodeURIComponent(item.id), body);
      await work.refresh();
    }
    await handled();
  };
  return <>
    {item.detail && <p className="whitespace-pre-wrap">{item.detail}</p>}
    {question && editor(item.kind === 'decision' ? item.options : [], item.kind === 'decision' ? 1000 : 6000)}
    <div className="flex flex-wrap gap-2">
      {question && <button type="button" className="tc-btn-brand" disabled={busy || !draft.trim()} onClick={() => act(handle)}>
        {item.kind === 'decision' ? en ? 'Reply' : '提交答复' : en ? 'Reply to member' : '回复成员'}</button>}
      {openChat(item.sessionId, item.kind === 'personal' ? item.id : undefined)}
      {!row.done && item.kind === 'personal' && <button type="button" className="tc-btn-secondary" disabled={busy}
        onClick={() => act(handled)}>{en ? 'Mark read' : '标为已读'}</button>}
      {!row.done && (item.kind === 'failed' || item.kind === 'interrupted') && <button type="button"
        className="tc-btn-secondary" disabled={busy} onClick={() => act(handle)}>{en ? 'Mark reviewed' : '标为已处理'}</button>}
    </div>
  </>;
}
