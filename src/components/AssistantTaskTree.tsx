import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CalendarDays, ChevronDown, ChevronRight, CornerDownRight, Lightbulb, Radar, RotateCw } from 'lucide-react';
import { ASSISTANT_SESSION_ID, isAssistantChat } from '../../shared/assistant-session';
import { assistantTaskGroup, retryableTask, type AssistantTask, type AssistantTaskAction, type AssistantTaskSnapshot } from '../../shared/assistant-tasks';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { useOverflowY } from '../hooks/useOverflowY';
import { DelegationTimeline } from './CommunicationTimeline';
import { ActivityAvatar } from './ActivityAvatar';
import { AgentAvatar } from './AgentAvatar';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';
import { AssistantDayPanel, useAssistantDay } from './AssistantDay';
import { PersonalFollowups } from './PersonalFollowups';
import { DiscussionPreference, LearningPanel, PlanSuggestion, useAssistantLearning, useSeenOffer } from './AssistantLearning';
import type { Message } from '../types';
import { AssistantRouting } from './AssistantRouting';
import { ForwardList, useConversationForwards } from './ConversationForwardLinks';
import { SettingDisclosure } from './SettingDisclosure';
import { AssistantTeamLaunch, type TeamMessageUpdate } from './AssistantTeamLaunch';
import { runQuickAction } from '../quickActions';
import { assistantAttention, type AssistantInbox } from './WorkInbox';
import './assistant-toolbar.css';

const endpoint = '/api/assistant/tasks';
type Editor = { action: 'supplement' | 'reassign'; task: AssistantTask; value: string };
const time = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};

const foldedKey = 'clab.assistant.foldedEvents';

function useAssistantToolbar(events: Set<string>) {
  const [manual, setManual] = useState(false);
  const [folded, setFolded] = useState(() => {
    try { return new Set<string>(JSON.parse(localStorage.getItem(foldedKey) || '[]')); }
    catch { return new Set<string>(); }
  });
  const expanded = manual || [...events].some(id => !folded.has(id));
  const fold = (keys: Iterable<string>) => {
    setManual(false);
    // Remember individual events so resolving one, reordering or polling cannot reopen the others.
    const ids = [...new Set([...folded, ...keys])].slice(-300);
    setFolded(new Set(ids));
    try { localStorage.setItem(foldedKey, JSON.stringify(ids)); } catch { /* In-memory only. */ }
  };
  const toggle = () => expanded ? fold(events) : setManual(true);
  return { expanded, toggle, fold, manual, folded };
}

export function AssistantTaskTree({ sessionId = ASSISTANT_SESSION_ID, onOpenSession, upsertGroupMessage, onLibrary, onRefresh, openRequest, onDraft, messages, refreshMessages,
  renderHeader, inbox, onInbox }: {
  sessionId?: string;
  renderHeader: (toggle: ReactNode) => ReactNode;
  inbox: AssistantInbox;
  onInbox: () => void;
  refreshMessages: (id: string, force: boolean) => void;
  onLibrary: (key: string) => void;
  onOpenSession: (id: string, message?: string) => void;
  upsertGroupMessage: TeamMessageUpdate;
  onDraft: (text: string, session?: string) => void;
  messages: Message[];
  onRefresh: () => Promise<unknown>;
  openRequest?: number;
}) {
  const en = useTranslation().locale === 'en';
  const forwards = useConversationForwards(sessionId, refreshMessages);
  const pastForwards = forwards.filter(link => link.status !== 'running');
  const [snapshot, setSnapshot] = useState<AssistantTaskSnapshot>({ tasks: [], agents: [] });
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<'day' | 'tasks' | 'learning' | 'review'>('tasks');
  const scroll = useOverflowY<HTMLDivElement>();
  useEffect(() => { if (scroll.el) scroll.el.scrollTop = 0; }, [section, scroll.el]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [stopTargets, setStopTargets] = useState<AssistantTask[]>();
  const reading = useRef<AbortController>();
  const sending = useRef(false);
  useEffect(() => {
    if (openRequest) { setSection('tasks'); setOpen(true); }
  }, [openRequest]);
  const refresh = useCallback(async () => {
    reading.current?.abort();
    const request = new AbortController();
    reading.current = request;
    try {
      const res = await api.get(endpoint, { signal: request.signal, cache: 'no-store' });
      if (!res.ok) throw new Error();
      const value: AssistantTaskSnapshot = await res.json();
      if (!request.signal.aborted) { setSnapshot(value); setOffline(false); }
    } catch { if (!request.signal.aborted) setOffline(true); }
  }, []);
  const { agents } = snapshot;
  const tasks = assistantTaskGroup(snapshot.tasks,sessionId);
  const active = tasks.filter(item => item.status === 'running');
  const paused = tasks.filter(item => item.status === 'paused');
  const stoppable = [...active, ...paused];
  const waiting = tasks.filter(item => item.waiting);
  const frequent = open || tasks.some(item => item.status === 'running' || item.status === 'starting');
  useEffect(() => {
    const reload = () => { if (!document.hidden) void refresh(); };
    reload();
    const timer = window.setInterval(reload, frequent ? 1500 : 4500);
    document.addEventListener('visibilitychange', reload);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', reload);
      reading.current?.abort();
    };
  }, [frequent, refresh]);

  const status = (task: AssistantTask) => {
    const key = task.waiting || (task.status === 'running' && task.activity && task.activity !== 'idle' ? task.activity : task.status);
    return (en ? {
      idle: 'Not started', starting: 'Starting', running: 'Working', paused: 'Paused', stopped: 'Stopped',
      failed: 'Failed', interrupted: 'Interrupted', finished: 'Completed', unanswered: 'No reply',
      approval: 'Awaiting approval', question: 'Waiting for an answer', thinking: 'Thinking', tool: 'Using a tool', writing: 'Writing',
    } : {
      idle: '未开始', starting: '正在启动', running: '执行中', paused: '已暂停', stopped: '已停止',
      failed: '失败', interrupted: '已中断', finished: '已完成', unanswered: '暂无回复',
      approval: '等待审批', question: '等待答复', thinking: '思考中', tool: '使用工具', writing: '正在回复',
    })[key];
  };
  const close = () => { setOpen(false); setSection('tasks'); setEditor(undefined); setStopTargets(undefined); setError(''); };
  const [discussion, setDiscussion] = useState<{ id: string; label: string; after?: string }>();
  const learning = useAssistantLearning(open, messages.length, (text, session) => { close(); onDraft(text, session); });
  const offer = sessionId === ASSISTANT_SESSION_ID ? learning.view?.offer : undefined;
  const plan = !learning.failed && (sessionId === ASSISTANT_SESSION_ID || learning.view?.plan?.sessionId === sessionId) && learning.view?.plan;
  const suggestion = plan || offer;
  const { pending, events } = assistantAttention(inbox, tasks,sessionId);
  const daily = useAssistantDay(sessionId === ASSISTANT_SESSION_ID || section === 'day', open && section === 'day');
  const dayPreview = sessionId === ASSISTANT_SESSION_ID && daily.fresh && !suggestion;
  if (dayPreview && daily.updated) events.add('day:' + daily.updated);
  const openDay = () => { setSection('day'); setOpen(true); };
  if (suggestion) events.add('offer:' + suggestion.id);
  const { expanded, toggle, fold, manual, folded } = useAssistantToolbar(events);
  const showOffer = suggestion && (manual || !folded.has('offer:' + suggestion.id));
  useSeenOffer(expanded && showOffer ? suggestion?.id : undefined);
  const go = (task: AssistantTask) => { close(); onOpenSession(task.id); };
  const send = async (action: AssistantTaskAction, items: AssistantTask[], value?: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    setStopTargets(undefined);
    try {
      const res = await api.post(endpoint, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action, targets: items.map(({ id, version }) => ({ id, version })),
          message: action === 'supplement' ? value : undefined, agentId: action === 'reassign' ? value : undefined,
        }),
      });
      if (!res.ok) {
        const problem = await res.json().catch(() => null);
        throw new Error(problem?.error || (en ? 'Refresh tasks and try again.' : '请刷新任务后重试'));
      }
      setEditor(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      sending.current = false;
      setBusy(false);
      await refresh();
      void onRefresh().catch(() => {});
    }
  };
  const heading = en ? 'Follow-ups and tasks' : '跟进与任务';
  const count = sessionId === ASSISTANT_SESSION_ID ? snapshot.personalCount ?? 0 : 0;
  const sections = en ? { day:'Daily brief', tasks: 'Tasks', learning: 'Learning', review: 'Review settings' }
    : { day:'今日简报', tasks: '跟进任务', learning: '主动学习', review: '复盘设置' };
  const summary = offline ? (en ? 'Could not refresh tasks' : '任务刷新失败') : [
    count && (en ? `${count} follow-ups` : `${count} 项跟进`),
    active.length && (en ? `${active.length} running` : `${active.length} 项执行中`),
    waiting.length && (en ? `${waiting.length} waiting` : `${waiting.length} 项等待处理`),
  ].filter(Boolean).join(en ? ', ' : '，');
  const cancel = en ? 'Cancel' : '取消';
  const seeAll = en ? 'View all' : '查看全部';
  const stop = en ? 'Stop' : '停止';
  const supplement = en ? 'Add instructions' : '补充要求';
  const reassign = en ? 'Reassign' : '改派';
  const children = new Map<string, AssistantTask[]>();
  for (const task of tasks) {
    const parent = isAssistantChat(task.parentId) ? ASSISTANT_SESSION_ID : task.parentId;
    const siblings = children.get(parent) ?? [];
    siblings.push(task);
    children.set(parent, siblings);
  }
  function branch(parent: string, depth: number) {
    const entries = children.get(parent);
    if (!entries) return null;
    return <ul className={depth && depth <= 4 ? 'ml-2 border-l border-[var(--tc-edge)] pl-2' : ''}>
      {[...entries].reverse().map(task => {
        const running = task.status === 'running';
        const frozen = task.status === 'paused';
        const candidates = agents.filter(a => a.id !== task.agentId).map(a => ({ label: a.name, value: a.id }));
        const current = editor?.task.id === task.id ? editor : undefined;
        const disabled = busy || offline || !!stopTargets || task.status === 'starting';
        return <li key={task.id} data-assistant-task={task.id} data-state={task.status}>
          <div className="flex flex-wrap items-center gap-2 border-b border-[var(--tc-edge)] py-3">
            <button type="button" className="flex min-w-0 max-w-full flex-[1_1_220px] items-center gap-2 rounded text-left"
              title={task.prompt || task.title} onClick={() => go(task)}>
              {depth > 0 && <CornerDownRight size={14} aria-hidden="true" className="shrink-0 text-[var(--td-text-color-secondary)]" />}
              <ActivityAvatar phase={task.waiting ?? (task.status === 'running' ? task.activity || task.status : task.status)}>
                <AgentAvatar id={task.agentId} name={task.agentName} tileSize={20} />
              </ActivityAvatar>
              <span className="min-w-0">
                <span className="block truncate text-body font-medium">{task.title}</span>
                <span className="flex flex-wrap items-center gap-x-2 text-secondary text-[var(--td-text-color-secondary)]">
                  <span>{task.agentName}</span>
                  <span className={task.status === 'failed' ? 'text-[var(--td-error-color)]' : undefined}>{status(task)}</span>
                  {task.elapsedMs !== undefined && <span className="tabular-nums">{time(task.elapsedMs)}</span>}
                </span>
              </span>
            </button>
            <div className="flex flex-wrap gap-1">
              <CompactButton variant="outline" disabled={disabled} onClick={() => setEditor({ task, action: 'supplement', value: '' })}>{supplement}</CompactButton>
              {running && <CompactButton variant="outline" disabled={disabled} onClick={() => void send('pause', [task])}>{en ? 'Pause' : '暂停'}</CompactButton>}
              {frozen && <CompactButton theme="primary" disabled={disabled} onClick={() => void send('resume', [task])}>{en ? 'Resume' : '继续'}</CompactButton>}
              {(running || frozen) && <CompactButton variant="outline" disabled={disabled} onClick={() => setStopTargets([task])}>{stop}</CompactButton>}
              {retryableTask(task) && <CompactButton variant="outline" disabled={disabled} onClick={() => void send('retry', [task])}>{en ? 'Retry' : '重试'}</CompactButton>}
              {!running && task.prompt && <CompactButton variant="outline" disabled={disabled || !candidates.length}
                onClick={() => setEditor({ task, action: 'reassign', value: candidates[0].value })}>{reassign}</CompactButton>}
            </div>
            {current && <form className="flex w-full flex-wrap items-center gap-2" onSubmit={event => {
              event.preventDefault();
              void send(current.action, [current.action === 'supplement' ? task : current.task], current.value);
            }}>
              {current.action === 'supplement'
                ? <textarea className="tc-input min-h-16 w-full resize-y px-2 py-1" maxLength={12000} aria-label={supplement} autoFocus
                    value={current.value} onChange={e => setEditor({ ...current, value: e.currentTarget.value })} />
                : <>
                  <p className="w-full break-words text-caption text-[var(--td-text-color-secondary)]">
                    {en ? 'Continue in this session with the selected agent' : '将原任务交给所选成员，在当前会话继续执行'}<br />{task.prompt}
                  </p>
                  <EnumSelect label={reassign} size="compact" value={current.value} options={candidates}
                    onChange={value => setEditor({ ...current, value })} />
                </>}
              <CompactButton variant="outline" disabled={busy} onClick={() => setEditor(undefined)}>{cancel}</CompactButton>
              <CompactButton type="submit" theme="primary" disabled={disabled || !current.value.trim() || (current.action === 'reassign' && current.task.version !== task.version)}>
                {current.action === 'reassign' ? reassign : running ? (en ? 'Queue' : '加入队列') : (en ? 'Send' : '发送')}
              </CompactButton>
            </form>}
          </div>
          {branch(task.id, depth + 1)}
        </li>;
      })}
    </ul>;
  }

  const toggleLabel = expanded ? (en ? 'Collapse assistant toolbar' : '收起助理工具栏')
    : (en ? 'Expand assistant toolbar' : '展开助理工具栏');
  return <>
    {renderHeader(<button type="button" data-assistant-toggle className="tc-pane-button tc-pane-button--label assistant-toggle"
      aria-label={toggleLabel} title={toggleLabel} aria-expanded={expanded} aria-controls="assistant-toolbar" onClick={toggle}>
      <Radar size={16} strokeWidth={1.75} aria-hidden="true" />
      <span>{en ? 'Follow-ups' : '跟进'}</span>
      <ChevronDown size={13} aria-hidden="true" />
      {!expanded && (events.size > 0 || dayPreview) && <i aria-hidden="true" />}
    </button>)}
    <section id="assistant-toolbar" hidden={!expanded} className="shrink-0 px-4 pt-1 pb-2" data-assistant-tree aria-label={heading}>
    <div className="tc-chat-column assistant-toolbar">
      <div className="assistant-toolbar-head">
        <button type="button" className="assistant-tasks" onClick={() => setOpen(true)}
          title={summary || (en ? 'Reminders, to-dos and follow-ups' : '提醒、待办与会话跟进')}>
          <Radar size={16} strokeWidth={1.75} aria-hidden="true" />
          <span className="truncate font-medium">{heading}</span>
        </button>
        {pending.length > 0 ? <button type="button" className="assistant-task-counts assistant-inbox text-secondary" onClick={onInbox}>
          {en ? 'Needs you' : '需要我'} ({pending.length})<ChevronRight size={13} aria-hidden="true" />
        </button> : summary && <span className="assistant-task-counts text-caption tabular-nums">{summary}</span>}
        <ForwardList sessionId={sessionId} links={forwards.filter(link => link.status === 'running')}
          openSession={onOpenSession} />
        <CompactButton variant="text" onClick={openDay} data-open-day>{sections.day}</CompactButton>
        <div className="assistant-actions">
          <AssistantTeamLaunch onOpenSession={onOpenSession} onMessage={upsertGroupMessage} />
          <CompactButton variant="text" onClick={() => runQuickAction('task-board')}>
            {en ? 'Task board' : '任务看板'}
          </CompactButton>
          <AssistantRouting />
          <CompactButton variant="text" onClick={() => setOpen(true)}>
            <span className="inline-flex items-center gap-1">{seeAll}<ChevronRight aria-hidden="true" /></span>
          </CompactButton>
        </div>
      </div>
      {dayPreview && <button type="button" className="assistant-suggestion" data-day-preview onClick={openDay}>
        <CalendarDays className="shrink-0" size={16} aria-hidden="true"/>
        <span className="assistant-suggestion-text">{daily.preview}</span>
        <span className="assistant-review">{en ? 'Open brief' : '看简报'}<ChevronRight size={14} aria-hidden="true"/></span>
      </button>}
      {plan && showOffer && <PlanSuggestion key={plan.id} plan={plan} learning={learning} onOpen={onOpenSession} />}
      {!plan && offer && <button type="button" className="assistant-suggestion" data-learning-preview hidden={!showOffer}
        title={offer.label} onClick={() => { setSection('learning'); setOpen(true); }}>
        <span className="assistant-bulb"><Lightbulb size={15} aria-hidden="true" /></span>
        <span className="assistant-suggestion-text">{offer.label}</span>
        <span className="assistant-review">{en ? 'Review' : '看看建议'}<ChevronRight size={14} aria-hidden="true" /></span>
      </button>}
    </div>
    </section>
    {discussion && <DiscussionPreference key={messages.at(-1)?.id} learning={learning} messages={messages}
      discussion={discussion} onClose={() => setDiscussion(undefined)} />}
    {open && <FeatureDialog title={heading} width={section === 'day' ? 600 : 740} height={section === 'day' ? undefined : 620} anchor="data-assistant-tree-dialog"
      onClose={close} actions={<button type="button" className="tc-icon-btn size-8" disabled={learning.busy}
        onClick={() => { void refresh(); learning.reload(); daily.refresh(); }}
        aria-label={en ? 'Refresh' : '刷新'} title={en ? 'Refresh' : '刷新'}><RotateCw size={16} /></button>}>
      <div className="assistant-sections" role="group" aria-label={heading}>
        {(['day','tasks', 'learning', 'review'] as const).map(id =>
          <button type="button" key={id} data-assistant-section={id} aria-pressed={section === id}
            onClick={() => setSection(id)}>
            {id === 'learning' && offer && <Lightbulb size={14} aria-hidden="true" />}
            {sections[id]}
          </button>)}
      </div>
      <div className="clab-feature-body tc-scroll-fade flex-1" ref={scroll.ref} data-fade={scroll.overflowing ? '1' : undefined}>
        {section === 'day' && <AssistantDayPanel day={daily} onOpen={(id,message) => { close(); onOpenSession(id,message); }}
          onDraft={text => { close(); onDraft(text, ASSISTANT_SESSION_ID); }} />}
        <div hidden={section === 'tasks' || section === 'day'}>
        <LearningPanel learning={learning} settings={section === 'review'} onOpen={(id, message) => { close(); onOpenSession(id, message); }}
          onDiscuss={(item, prompt) => {
            setDiscussion({ id: item.id, label: item.label, after: messages.at(-1)?.id });
            if (offer?.id === item.id) fold(['offer:' + item.id]);
            close();
            onDraft(prompt);
          }}
          onLater={id => { fold(['offer:' + id]); close(); }}
          onLibrary={key => { close(); onLibrary(key); }} />
        </div>
        <div hidden={section !== 'tasks'}>
        {summary && !offline && <p className="mb-2 text-secondary text-[var(--td-text-color-secondary)]">{summary}</p>}
        <PersonalFollowups controller={sessionId} onChange={async () => { daily.refresh(); await refresh(); }} onOpen={id => { close(); onOpenSession(id); }} />
        {pastForwards.length > 0 && <SettingDisclosure label={en ? 'Forwarding history' : '转发记录'} data-forward-history>
          <ForwardList history sessionId={sessionId} links={pastForwards}
            openSession={(id, message) => { close(); onOpenSession(id, message); }} />
        </SettingDisclosure>}
        <h3 className="py-2 text-body font-medium">{en ? 'Delegated tasks' : '委派任务'}</h3>
        {!!tasks.length && <SettingDisclosure label={en ? 'Communication timeline' : '通信时间线'} className="mb-2" data-delegation-timeline>
          <div className="flex h-80 flex-col"><DelegationTimeline tasks={tasks} communications={snapshot.communications}
            open={(id, message) => { close(); onOpenSession(id, message); }} /></div>
        </SettingDisclosure>}
        {branch(ASSISTANT_SESSION_ID, 0)}
        {!tasks.length && <p className="tc-hint">{en ? 'No delegated tasks' : '还没有委派任务'}</p>}
        </div>
      </div>
      {section === 'tasks' && (error || offline) && <p role="alert" className="max-h-20 overflow-y-auto break-words px-5 py-2 text-caption text-[var(--td-error-color)]">
        {error || (en ? 'Could not refresh tasks' : '任务刷新失败')}
      </p>}
      {section === 'tasks' && !!(stopTargets || stoppable.length) && <div className="clab-feature-footer flex-wrap">
        {stopTargets ? <>
          <span className="mr-auto text-caption">{en ? 'Stop selected tasks and their delegated work?' : '停止所选任务及其派发的下级任务？'}</span>
          <CompactButton variant="outline" onClick={() => setStopTargets(undefined)}>{cancel}</CompactButton>
          <CompactButton theme="danger" disabled={busy || offline} onClick={() => void send('stop', stopTargets)}>{en ? 'Confirm stop' : '确认停止'}</CompactButton>
        </> : <>
          {!!active.length && <CompactButton variant="outline" disabled={busy || offline} onClick={() => void send('pause', active)}>{en ? 'Pause all' : '暂停全部'}</CompactButton>}
          {!!paused.length && <CompactButton variant="outline" disabled={busy || offline} onClick={() => void send('resume', paused)}>{en ? 'Resume all' : '继续全部'}</CompactButton>}
          <CompactButton variant="outline" disabled={busy || offline} onClick={() => setStopTargets(stoppable)}>{en ? 'Stop all' : '停止全部'}</CompactButton>
        </>}
      </div>}
    </FeatureDialog>}
  </>;
}
