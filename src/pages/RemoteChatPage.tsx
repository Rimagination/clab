import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Link2, MessageCircle, Monitor, RefreshCw, Search, Send, Square, Unplug } from 'lucide-react';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { AgentAvatar } from '../components/AgentAvatar';
import { ChatMessages } from '../components/ChatMessages';
import { RemoteAnswerSources } from '../components/kb/RemoteAnswerSources';
import { DetailEmptyState } from '../components/DetailEmptyState';
import { ResumeNotice } from '../components/ResumeNotice';
import { SessionHistoryError } from '../components/SessionHistoryError';
import { ResearchQueueBar, ResearchQuestion } from '../components/ResearchQueueBar';
import { lastTurn } from '../../shared/failed-turn';
import { ResearchAssignmentPreview } from '../components/ResearchAssignmentPreview';
import { GroupCollaborationPanel } from '../components/GroupCollaborationPanel';
import { RemoteDevelopmentPanel, RemotePreview } from '../components/RemoteDevelopmentPanel';
import { RemoteInbox } from '../components/RemoteInbox';
import { GroupAvatar, groupAvatarMembersOf } from '../components/UserAvatar';
import { useAgentRegistry } from '../hooks/useAgentRegistry';
import { notifyRunsChanged, useBackgroundActivity } from '../hooks/useBackgroundTasks';
import { useChat } from '../hooks/useChat';
import { useGroupChat } from '../hooks/useGroupChat';
import { useResearchQueue } from '../hooks/useResearchQueue';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useSessions } from '../hooks/useSessions';
import { useTheme } from '../hooks/useTheme';
import type { Message, MessageDelivery } from '../types';
import { conversationAgentLabel } from '../../shared/conversation-agent';
import type { RemoteWorkspaceGrant } from '../../shared/remote-chat';
import appLogo from '../assets/app-logo-graphite.png';
import './remote-chat.css';

const sessionTitle = (title?: string | null) => title || '未命名会话';

function enterConnect(data: { paired?: boolean; phone?: boolean }) {
  const link = new URL(location.href);
  // Host capability only. Pairing fragments and explicit full-workspace links
  // stay here, even when a previous device cookie is still present.
  if (!data.paired || !data.phone || link.hash || link.searchParams.has('phone')) return false;
  link.searchParams.set('phone', '1');
  location.replace(link.href);
  return true;
}

export default function RemoteChatPage() {
  useTheme();
  const [paired, setPaired] = useState<boolean | null>(null);
  const [connectAvailable, setConnectAvailable] = useState(false);
  const [workspace, setWorkspace] = useState<RemoteWorkspaceGrant>();
  const [previewPort, setPreviewPort] = useState<number>();
  const browserLink = new URLSearchParams(window.location.hash.slice(1)).get('browser') === '1';
  const [code, setCode] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('pair') ?? '');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const check = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await api.get('/api/remote/session', { signal });
      if (!response.ok) throw new Error('无法连接原主机，请检查主机与网络连接。');
      const data = await response.json();
      if (enterConnect(data)) return;
      setConnectAvailable(data.phone === true);
      setPaired(data.paired === true);
      setWorkspace(data.workspace);
      setPreviewPort(data.previewPort);
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    void check(abort.signal);
    // 主机撤销设备后，让已经打开的页面也退出。
    const timer = window.setInterval(() => {
      if (!document.hidden) void check(abort.signal);
    }, 15_000);
    return () => { abort.abort(); window.clearInterval(timer); };
  }, [check]);

  async function pair() {
    setBusy(true);
    setError('');
    try {
      const response = await api.post('/api/remote/pair', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, name: name.trim() || (window.matchMedia('(pointer: coarse)').matches ? '手机浏览器' : '电脑浏览器') }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '配对失败。');
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      if (enterConnect(data)) return;
      setConnectAvailable(data.phone === true);
      setCode('');
      setPaired(true);
      setWorkspace(data.workspace);
      setPreviewPort(data.previewPort);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (paired && !code) {
    const logout = async () => {
      const response = await api.post('/api/remote/logout');
      if (response.ok || response.status === 401) setPaired(false);
    };
    if (previewPort) return <main className="flex h-dvh flex-col bg-[var(--tc-surface-chrome)] text-[var(--td-text-color-primary)]">
      <header className="flex items-center justify-between border-b border-[var(--tc-edge)] px-4 py-2">
        <h1 className="text-title font-semibold">Clab 浏览器串流</h1>
        <button type="button" className="tc-btn-secondary" onClick={()=>void logout()}>解除配对</button>
      </header>
      <RemotePreview port={previewPort} />
    </main>;
    return <RemoteWorkspace workspace={workspace} onLogout={logout} connectAvailable={connectAvailable} />;
  }

  return (
    <main className="flex h-dvh items-center justify-center overflow-y-auto bg-[var(--tc-surface-chrome)] px-4 text-[var(--td-text-color-primary)]">
      <form onSubmit={event => { event.preventDefault(); void pair(); }}
        className="w-full max-w-sm space-y-4 rounded-2xl border border-[var(--tc-edge)] bg-[var(--tc-surface-raised)] p-6">
        <img src={appLogo} width={40} height={40} alt="Clab" />
        <h1 className="text-title-lg font-semibold">连接这台设备</h1>
        <p className="text-body text-[var(--td-text-color-secondary)]">
          {code ? browserLink ? '仅访问原主机指定的开发网页，配对 1 小时后失效。' : '打开原主机的会话和任务。' : '在运行任务的电脑打开「设置 → 远程访问」，点「生成配对链接」，再在这台设备打开。'}
        </p>
        {code && <>
          <button type="submit" disabled={busy} className="tc-btn-brand min-h-11 w-full"><Link2 size={15} />{busy ? '正在配对…' : browserLink ? '配对并打开浏览器' : '配对并打开会话'}</button>
          <details className="text-body text-[var(--td-text-color-secondary)]">
            <summary className="cursor-pointer py-1">为设备起名（选填）</summary>
            <label className="sr-only" htmlFor="remote-device-name">设备名称</label>
            <input id="remote-device-name" value={name} onChange={event => setName(event.target.value)} maxLength={50}
              placeholder="例如：我的手机" className="tc-input mt-1 w-full px-3 py-2" />
          </details>
        </>}
        {!code && paired === null && !error && <p role="status" className="text-body">正在连接…</p>}
        {error && <p role="alert" className="text-body text-[var(--td-error-color)]">{error}</p>}
      </form>
    </main>
  );
}

const deliveryStorageKey = (id: string) => `clab.remoteDelivery.${id}`;

function restoreDelivery(id: string): MessageDelivery | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(deliveryStorageKey(id)) ?? 'null');
    if (saved?.sessionId === id && typeof saved.messageId === 'string' && typeof saved.text === 'string') {
      return { ...saved, status: saved.status === 'rejected' ? 'rejected' : 'unknown' };
    }
  } catch { /* The draft is still available when session storage is unavailable. */ }
  return null;
}

function RemoteWorkspace({ onLogout, workspace, connectAvailable }: {
  onLogout: () => Promise<void>; workspace?: RemoteWorkspaceGrant; connectAvailable: boolean;
}) {
  const navigate = useNavigate();
  const openFull = (id?: string) => navigate((id ? '/remote/chat/' + encodeURIComponent(id) : '/remote') +
    (connectAvailable ? '?phone=0' : ''));
  const routeId = matchPath('/remote/chat/:id', useLocation().pathname)?.params.id ?? null;
  const narrow = useMediaQuery('(max-width: 699px)');
  const store = useSessions();
  const { currentSession, setCurrentSessionId, fetchSessions, sessionsLoadFailed, loadSessionMessages, messageLoadFailures, updateSessionMessages, updateSession } = store;
  const registry = useAgentRegistry();
  const { runs, researchSessionIds, status: activityStatus } = useBackgroundActivity(true);
  const end = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [deliveries, setDeliveries] = useState<Record<string, MessageDelivery | null>>({});
  const delivery = routeId ? (deliveries[routeId] === undefined ? restoreDelivery(routeId) : deliveries[routeId]) : null;
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [developmentOpen, setDevelopmentOpen] = useState(() => !!workspace && new URLSearchParams(location.search).get('workspace') === '1');
  const showDevelopment = developmentOpen && !!workspace;
  const groupMode = currentSession?.kind === 'group';
  const researchMode = groupMode && currentSession.orchestration === 'research';
  const research = useResearchQueue(researchMode ? routeId ?? undefined : undefined, loadSessionMessages);
  const recordDelivery = useCallback((event: MessageDelivery) => {
    setDeliveries(previous => ({ ...previous, [event.sessionId]: event.status === 'accepted' ? null : event }));
    try {
      const key = deliveryStorageKey(event.sessionId);
      if (event.status === 'accepted') sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(event));
    } catch { /* Keep the current status in memory if storage is unavailable. */ }
    if (event.status === 'rejected') notifyRunsChanged();
  }, []);
  const chat = useChat({ ...store, selectedModel: currentSession?.model ?? '', getAgent: () => undefined, onDelivery: recordDelivery });
  const { inputValue: draft, setInputValue: setDraft, clearInputIfUnchanged } = chat;
  const groupDelivery = useCallback((event: MessageDelivery) => {
    if (event.status === 'accepted') clearInputIfUnchanged(event.text);
    recordDelivery(event);
  }, [clearInputIfUnchanged, recordDelivery]);
  const upsert = useCallback((message: Message) => {
    if (!routeId) return;
    updateSessionMessages(routeId, messages => messages.some(row => row.id === message.id)
      ? messages.map(row => row.id === message.id ? { ...row, ...message } : row)
      : [...messages, message]);
  }, [routeId, updateSessionMessages]);
  const group = useGroupChat({
    currentSessionId: groupMode ? routeId : null,
    agentIds: currentSession?.agentIds ?? [],
    orchestration: currentSession?.orchestration ?? 'dispatch',
    title: currentSession?.title,
    upsertMessage: upsert,
    onDelivery: groupDelivery,
  });

  useEffect(() => { void fetchSessions().then(() => setLoaded(true)); }, [fetchSessions]);
  useEffect(() => {
    setCurrentSessionId(routeId);
    setError('');
  }, [routeId, setCurrentSessionId]);

  const loading = chat.isLoading || group.isLoading;
  const runningIds = new Set([...researchSessionIds, ...runs.flatMap(run => run.sessionId ? [run.sessionId] : [])]);
  const hostBusy = !!routeId && runningIds.has(routeId);
  const researchActive = researchMode && (group.isLoading || hostBusy || research.queue?.active === true);
  const observedRun = useRef<{ routeId: string | null; active: boolean } | undefined>(undefined);
  useEffect(() => {
    if (activityStatus === 'ready' && observedRun.current?.routeId === routeId && observedRun.current?.active && !hostBusy && routeId && !loading) {
      void loadSessionMessages(routeId, true);
    }
    observedRun.current = { routeId, active: hostBusy };
  }, [activityStatus, hostBusy, loading, routeId, loadSessionMessages]);

  const size = currentSession?.messages.length ?? 0;
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [routeId, size]);

  const agent = registry.getAgent(currentSession?.agentId);
  const historyFailed = !!routeId && messageLoadFailures.has(routeId);
  const waitingForDelivery = delivery?.status === 'pending' || delivery?.status === 'unknown';
  const canSend = !!currentSession && currentSession.id === routeId && store.isMessagesLoaded(routeId) &&
    currentSession.scenarioId !== 'image' && (!hostBusy || researchMode) && !syncing &&
    !historyFailed && activityStatus === 'ready' && !waitingForDelivery;

  async function submitResearch(mode: 'queue' | 'steer') {
    if (canSend && draft.trim() && await research.submit(draft, mode)) clearInputIfUnchanged(draft);
  }

  async function send() {
    if (!canSend || !draft.trim()) return;
    if (researchMode && !researchActive) {
      const id = research.continuationFor(draft, lastTurn(currentSession?.messages ?? [])?.prompt.id);
      if (id) {
        if (await research.continueTask(id)) clearInputIfUnchanged(draft);
        return;
      }
    }
    if (researchMode && (researchActive || research.queue?.paused || research.queue?.items.length || research.queue?.task?.decision)) {
      await submitResearch('queue');
      return;
    }
    if (loading) return;
    if (groupMode) {
      await group.sendGroupMessage(draft);
    } else {
      await chat.sendMessage(draft);
    }
  }

  async function refresh(listOnly = false) {
    setSyncing(true);
    try {
      if (routeId && !listOnly) {
        const messages = await loadSessionMessages(routeId, true);
        if (messages && delivery?.status === 'unknown') {
          if (messages.some(message => message.id === delivery.messageId)) {
            clearInputIfUnchanged(delivery.text);
            recordDelivery({ ...delivery, status: 'accepted' });
          } else if (activityStatus === 'ready' && !hostBusy) {
            recordDelivery({ ...delivery, status: 'rejected' });
          }
        }
      } else await fetchSessions();
    } finally { setSyncing(false); }
  }

  const visible = store.sessions.filter(session => (session.title ?? '').toLowerCase().includes(search.trim().toLowerCase()));
  const activeSessions = visible.filter(session => runningIds.has(session.id));
  const rows = [...activeSessions, ...visible.filter(session => !runningIds.has(session.id))];

  return (
    <main className="flex h-dvh min-h-0 flex-col bg-[var(--tc-surface-content)] text-[var(--td-text-color-primary)]" data-remote-chat>
      {routeId && <RemoteAnswerSources key={routeId} sessionId={routeId} />}
      <header className="remote-workspace-top">
        {connectAvailable ? <a className="remote-return" href={location.pathname + '?phone=1'} title="返回 Clab Connect" aria-label="返回 Clab Connect">
          <ArrowLeft size={16} aria-hidden="true" /><img src={appLogo} width={24} height={24} alt="" />
        </a> : <img src={appLogo} width={24} height={24} alt="" />}
        <span className="remote-workspace-name">Clab</span>
        <span className="remote-host-mark"><span aria-hidden="true" />原主机</span>
        <RemoteInbox onOpen={id => { setDevelopmentOpen(false); openFull(id); }} />
        {workspace && <button type="button" className="tc-btn-secondary" aria-pressed={showDevelopment}
          onClick={() => setDevelopmentOpen(value => !value)}>
          {showDevelopment ? <MessageCircle size={14} /> : <Monitor size={14} />}
          {showDevelopment ? '返回聊天' : '开发工作区'}
        </button>}
        <button type="button" aria-label="断开设备" title="断开设备" onClick={() => void onLogout().catch(() => setError('无法断开，请重试。'))}
          className="tc-icon-btn remote-icon-control ml-auto" disabled={loading}>
          <Unplug size={16} aria-hidden="true" />
        </button>
      </header>
      {error && <p role="alert" className="px-4 py-2 text-body text-[var(--td-error-color)]">{error}</p>}
      {activityStatus === 'error' && <div data-remote-activity-error role="status"
        className="flex items-center justify-between gap-2 bg-[var(--tc-fill-hover)] px-4 py-2 text-body">
        <span>暂时无法确认原主机的任务状态，恢复后可继续发送。</span>
        <button type="button" className="tc-btn-secondary" onClick={notifyRunsChanged}>重试</button>
      </div>}
      <div className="flex min-h-0 flex-1">
        {(!narrow || (!routeId && !showDevelopment)) && <aside className={`remote-conversations ${narrow ? 'w-full' : 'w-64'}`}>
          <h1 className="remote-session-list-title">会话与任务</h1>
          <div className="flex items-center gap-2">
            <label className="tc-input remote-search"><Search size={15} aria-hidden="true" />
              <input aria-label="搜索原主机会话" placeholder="搜索会话" value={search} onChange={event => setSearch(event.target.value)} />
            </label>
            <button type="button" aria-label="刷新会话" title="刷新会话" className="tc-icon-btn remote-icon-control"
              disabled={loading || syncing} onClick={() => void refresh(true)}><RefreshCw size={15} /></button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {rows.map((session, index) => {
              const rowAgent = registry.getAgent(session.agentId);
              const rowName = rowAgent?.name ?? conversationAgentLabel(session.agentId ?? 'unknown');
              const active = index < activeSessions.length;
              return <Fragment key={session.id}>
                {activeSessions.length > 0 && (index === 0 || index === activeSessions.length) &&
                  <h2 className="px-2 pb-1 pt-2 text-caption font-medium text-[var(--td-text-color-secondary)]">
                    {active ? '正在执行' : '其他会话'}
                  </h2>}
                <button type="button" aria-current={session.id === routeId ? 'page' : undefined}
                  data-remote-running={active || undefined}
                  disabled={loading} onClick={() => {
                    setDevelopmentOpen(false);
                    openFull(session.id);
                  }}
                  className={`tc-list-item remote-session-item${session.id === routeId ? ' is-active' : ''}`}>
                  {session.kind === 'group' ? <GroupAvatar members={groupAvatarMembersOf(session.agentIds, registry.getAgent)} />
                    : <AgentAvatar id={session.agentId ?? ''} name={rowName} icon={rowAgent?.icon ?? session.agentId} src={rowAgent?.logoUrl} />}
                  <span className="min-w-0 flex-1 truncate">{sessionTitle(session.title)}</span>
                  {active && <span className="remote-run-label">运行中</span>}
                  <ChevronRight size={15} className="remote-item-chevron" aria-hidden="true" />
                </button>
              </Fragment>;
            })}
            {sessionsLoadFailed && <p role="alert" className="p-3 text-body text-[var(--td-text-color-secondary)]">暂时无法读取会话列表，请刷新重试。</p>}
            {!visible.length && !sessionsLoadFailed && <p className="p-3 text-body text-[var(--td-text-color-secondary)]">{loaded ? '没有符合条件的会话' : '正在读取原主机的会话…'}</p>}
          </div>
        </aside>}
        {workspace && <section hidden={!showDevelopment} className={showDevelopment ? 'flex min-h-0 min-w-0 flex-1 flex-col' : ''}>
          <RemoteDevelopmentPanel key={workspace.sessionId} workspace={workspace} visible={showDevelopment} />
        </section>}
        {!showDevelopment && (!narrow || routeId) && <section className="flex min-h-0 min-w-0 flex-1 flex-col">
          {currentSession?.id === routeId && currentSession ? <>
            <div className="remote-thread-heading">
              {narrow && <button type="button" className="tc-icon-btn remote-icon-control" aria-label="会话与任务" title="会话与任务" disabled={loading}
                onClick={() => openFull()}><ArrowLeft size={20} aria-hidden="true" /></button>}
              <h1 className="min-w-0 flex-1 truncate" title={sessionTitle(currentSession.title)}>{sessionTitle(currentSession.title)}</h1>
              {hostBusy && !researchMode && <span role="status" className="remote-run-label">运行中</span>}
              {researchMode && <GroupCollaborationPanel key={currentSession.id} sessionId={currentSession.id} groupTitle={currentSession.title} research={researchMode} showBook={false}
                onMemoryChange={groupMemory => updateSession(currentSession.id, { groupMemory })} />}
              {narrow && <button type="button" aria-label="刷新会话" title="刷新会话" disabled={loading || syncing}
                className="tc-icon-btn remote-icon-control"
                onClick={() => void refresh()}><RefreshCw size={15} /></button>}
            </div>
            {historyFailed && <SessionHistoryError key={routeId} onRetry={refresh} />}
            <details key={currentSession.id} className="remote-thread-location">
              <summary><Monitor size={13} aria-hidden="true" />会话位置：原主机<ChevronRight size={13} aria-hidden="true" /></summary>
              <p className="mt-2">聊天记录保存在原主机的 Clab「{sessionTitle(currentSession.title)}」。</p>
              <p className="mt-1 break-all">工作文件夹　{currentSession.cwd || (groupMode ? '未绑定，可在电脑的群聊设置中选择。' : '未绑定')}</p>
            </details>
            {groupMode && currentSession.groupMemory && (
              <details className="shrink-0 border-b border-[var(--tc-edge)] px-4 py-2 text-caption">
                <summary className="cursor-pointer">协作指令</summary>
                <p className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words">{currentSession.groupMemory}</p>
              </details>
            )}
            <div className="remote-thread">
              <ChatMessages messages={currentSession.messages} models={[]} messagesEndRef={end}
                getAgent={registry.getAgent} agent={agent} groupMode={groupMode} researchMode={researchMode} currentSessionId={routeId}
                researchTask={researchMode ? research.queue?.task : undefined}
                groupFollowup={researchMode && <ResearchQuestion research={research} active={researchActive} />}
                renderResearchActivity={researchMode ? process => <ResearchQueueBar key={routeId}
                  research={research} active={researchActive} draft={canSend ? draft : ''} process={process}
                  onStop={group.isLoading && !research.queue?.active ? group.stopRun : undefined}
                  onSubmit={mode => void submitResearch(mode)} /> : undefined}
                sessionTitle={currentSession.title} reviewPending={loading || hostBusy || researchActive} />
              {researchMode && research.queue?.proposal && <ResearchAssignmentPreview key={research.queue.proposal.id}
                proposal={research.queue.proposal} pending={research.pending} onDecide={research.decideAssignment} />}
            </div>
            {chat.resumePrompt?.sessionId === routeId && <div className="shrink-0 px-3">
              <ResumeNotice info={chat.resumePrompt.info} onChoose={choice => void chat.resolveResumeConfirm(choice)} />
            </div>}
            {delivery && chat.resumePrompt?.sessionId !== routeId && <div
              data-remote-delivery={delivery.status} role="status"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2 text-body text-[var(--td-text-color-secondary)]">
              <span>{delivery.status === 'pending' ? '正在等待原主机确认…'
                : delivery.status === 'unknown' ? '暂时无法确认是否送达。请先检查原会话。'
                : '消息未送达，草稿已保留。'}</span>
              {delivery.status === 'unknown' && <button type="button" className="tc-btn-secondary"
                disabled={syncing} onClick={() => void refresh()}>检查送达</button>}
            </div>}
            <form className="remote-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
              <div className="remote-composer-field">
                <textarea aria-label="续聊消息" value={draft} rows={2} onChange={event => setDraft(event.target.value)}
                  placeholder={currentSession.scenarioId === 'image' ? '请在原主机继续生图会话' : researchActive ? '输入下一项任务或方向修正' : hostBusy && !loading ? '原会话正在回复，结束后可继续' : '继续聊…'}
                  disabled={currentSession.scenarioId === 'image'}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault(); void send();
                    }
                  }} />
                {loading && !researchMode ? <button type="button" className="tc-btn-secondary" onClick={() => groupMode ? group.stopRun() : chat.handleStop()}><Square size={14} />停止</button>
                  : <button type="submit" className="tc-btn-brand tc-send-button" disabled={!canSend || !draft.trim()}><Send size={14} />发送</button>}
              </div>
            </form>
          </> : routeId ? (
            <>
            {narrow && <button type="button" className="tc-icon-btn remote-icon-control m-2 self-start" aria-label="会话与任务" title="会话与任务"
              disabled={loading} onClick={() => openFull()}><ArrowLeft size={20} aria-hidden="true" /></button>}
            <p className="m-auto px-4 py-6 text-body text-[var(--td-text-color-secondary)]">
              {sessionsLoadFailed ? '暂时无法读取原主机的会话，请返回会话列表刷新。'
                : loaded ? '原主机上找不到这条会话' : '正在打开原会话…'}
            </p>
            </>
          ) : <DetailEmptyState message="从左侧选择要继续的会话" />}
        </section>}
      </div>
    </main>
  );
}
