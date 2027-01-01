import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FirstTaskAction } from '../firstTask';
import {
  ArrowLeft,
  ChevronRight,
  ListChecks,
  Ellipsis,
  Send,
  BookOpenText,
  Plus,
  Search,
  Pin,
  MessagesSquare,
  RefreshCw,
  Download,
  SquarePen,
} from 'lucide-react';
import { ExternalActivity } from './ExternalActivity';
import { formatTps, totalTps } from '../../shared/output-speed';
import { ActivityAvatar } from './ActivityAvatar';
import { useConversationMotion } from '../hooks/useConversationMotion';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { AgentAvatar } from './AgentAvatar';
import { ClabAvatar } from './ClabAvatar';
import { AgentHoverCard } from './AgentHoverCard';
import { oldestProgress, QUIET_MS, useFinishedTurns, type BackgroundTask, type UnreadReply } from '../hooks/useBackgroundTasks';
import { formatHandledDurationText } from '../../shared/trace';
import { GroupAvatar, groupAvatarMembersOf } from './UserAvatar';
import type { ConversationMenuTrigger, LocalConversation, LocalConversationPatch } from './ConversationActions';
import { ConversationRowActions } from './ConversationRowActions';
import { ConversationHoverRow } from './ConversationHoverRow';
import { ChildMatches, ChildUnread, ConversationBranch, PinnedChildren, type ChildHub } from './ChildChats';
import { chatFailureOf, nativeFailureText } from '../utils/chatFailure';
import { lastTurn, openCodeRefusalOnly } from '../../shared/failed-turn';
import { useSkippedFailures } from '../hooks/useSkippedFailures';
import { MENU_ITEM_CLASS } from './menuItem';
import {
  SEARCH_PILL_CLASS,
  SEARCH_ROW_CLASS,
  ROUND_ADD_CLASS,
  SEARCH_ICON_SIZE,
  ADD_ICON_SIZE,
} from './columnHeader';
import {
  type SessionFlags,
  useSessionFlags,
  setManuallyUnread,
} from '../sessionFlags';
import { useAgentRemarks } from '../agentRemarks';
import { usePermissionSnapshot, type PendingPermission } from '../permissions/permissionStore';
import { permissionWaitingDetail } from './PermissionCard';
import { useTranslation } from '../i18n';
import { runQuickAction } from '../quickActions';
import { FleetFilter, FleetSessions, useFleetList } from './FleetLists';
import { useOrganizer, openOrganizer, organize, remoteSections } from '../sessionOrganizer';
import { refKey } from '../../shared/session-organizer';
import { MessagePlugin } from 'tdesign-react';
import { agentStatusViewOf, type RegisteredAgent, type Session } from '../types';
import { conversationExcerpt, historyTitle } from '../../shared/conversation-preview';
import { CHAT_ATTACHMENT_ONLY_PROMPT } from '../../shared/pasted-image';
import { isAutoSessionTitle } from '../../shared/session-title';
import { api } from '../api';
import { AssistantIdea, AssistantPreview, type AssistantPresence } from './AssistantPresence';
import type { AssistantInbox } from './WorkInbox';
import { conversationAgent, conversationAgentLabel, matchesConversationProject } from '../../shared/conversation-agent';
import { ConversationFilterChips, ConversationFilters, type ConversationScope } from './ConversationFilters';
import { SidebarQuota } from './QuotaPace';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE, isAssistantTopic, isAssistantChat } from '../../shared/assistant-session';

const ARCHIVE_LIST_PAGE_SIZE = 30;

function ConversationSummary({ title, text }: { title: string; text?: string | null }) {
  const { t } = useTranslation();
  const summary = text === CHAT_ATTACHMENT_ONLY_PROMPT ? t('chat.turnNav.attachment') : text;
  if (!summary || summary === title.trim()) return null;
  return <span className="tc-sidebar-row-summary block min-w-0 truncate text-caption font-normal text-[var(--td-text-color-secondary)]">
    {summary}
  </span>;
}

const CONVERSATION_VIEWS = [
  { id: 'chats', label: 'nav.chats' },
  { id: 'local', label: 'chat.history.local' },
] as const;
type ConversationView = (typeof CONVERSATION_VIEWS)[number]['id'];
const TASK_SECTIONS = [
  'chat.tasks.approval',
  'chat.tasks.running',
  'chat.tasks.pinned',
  'chat.tasks.recent',
] as const;

const ACTIVITY_COPY = {
  idle: ['chat.status.turnRunning', 'chat.busy.overtime', 'chat.busy.working', 'chat.busy.sleeves'],
  thinking: ['chat.status.thinking', 'chat.busy.huddle', 'chat.busy.thinking', 'chat.busy.angle'],
  tool: ['chat.status.callingTool', 'chat.busy.toolbox', 'chat.busy.tools', 'chat.busy.shift'],
  writing: ['chat.status.writing', 'chat.busy.typing', 'chat.busy.pen', 'chat.busy.words'],
} as const;

// 只轮换当前阶段的文案。独立更新这一行，不影响整份会话列表和搜索摘要。
function RunningPreview({ phase, run }: { phase: keyof typeof ACTIVITY_COPY; run?: BackgroundTask }) {
  const { t, locale } = useTranslation();
  const [label, ...phrases] = ACTIVITY_COPY[phase];
  const [index, setIndex] = useState(0);
  const [, tick] = useState(0);
  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if (!reduce.matches) setIndex(i => (i + 1) % phrases.length);
      else tick(n => n + 1);
    }, 7000);
    return () => window.clearInterval(timer);
  }, [phrases.length]);
  const quietFor = run ? Date.now() - (run.lastProgressAt ?? run.startedAt) : 0;
  if (quietFor >= QUIET_MS) {
    const hint = t('chat.watch.quiet', { time: formatHandledDurationText(quietFor, locale) ?? '' });
    return <span className="min-w-0 truncate text-caption text-[var(--td-warning-color-active)]"
      data-quiet-preview title={hint}>{hint}</span>;
  }
  return <span className="min-w-0 truncate text-caption" data-running-preview={phase}
    style={{ color: 'var(--tc-activity-color)' }} title={t(label)}>
    <span className="sr-only">{t(label)}</span>
    <span key={index} aria-hidden="true">{t(phrases[index])}</span>
  </span>;
}

interface ConversationListProps {
  /** The archive is mounted in Settings only, independently of the sidebar tab. */
  archivedOnly?: boolean;
  assistantPresence: AssistantPresence;
  unreadReplies: Map<string, UnreadReply>;
  assistantInbox: AssistantInbox;
  childHub: ChildHub;
  sessions: Session[];
  currentSessionId: string | null;
  authRequired?: boolean;
  selectedArchiveKey: string | null;
  libraryRevision: number;
  initialScope?: ConversationScope;
  initialQuery?: string;
  onBackToProject?: () => void;
  /** 头像与第二行共用当前会话的运行阶段。 */
  activeRuns?: BackgroundTask[];
  runningIds: string[];
  getAgent: (id: string | undefined) => RegisteredAgent | undefined;
  onNewTask: () => void;
  firstAction?: FirstTaskAction;
  onOpenSchedules: () => void;
  onOpenKnowledgeSearch: (scope: ConversationScope, query: string) => void;
  onOpenLocalConversation: (key: string) => void;
  onCloseLocalConversation: () => void;
  /** 点「+」菜单里的「重新探测」：去通讯录（那里才是发现 / 探测 Agent 的地方） */
  onAddContacts: () => void;
  onSelect: (sessionId: string) => void;
  onConversationMenu: ConversationMenuTrigger;
  onPinConversation: (id: string, pinned: boolean) => Promise<unknown>;
  onArchiveConversation: (id: string, archived: boolean) => Promise<unknown>;
  onUpdateLocal: (key: string, patch: LocalConversationPatch) => Promise<unknown>;
  /** 窄屏单栏模式：铺满整宽、不要右边线 */
  compact?: boolean;
  hidden?: boolean;
  onStartGroup: () => void;
}

type RowNotice = 'question' | 'decision' | 'failed' | 'interrupted';
type RowActions = Pick<ConversationListProps, 'onSelect' | 'onConversationMenu' | 'onPinConversation' | 'onArchiveConversation'>;

// 行的事件处理器会被 React 保留到下一次更新。只传展示字段，避免它们引用整段会话历史。
const SessionRow = memo(function SessionRow({
  id, kind, cwd, agentIds, agentId, pinned, archivedAt, clientSource, needsPreview, reconnecting, refusal,
  agent, displayName, title, preview, lastAt, time, unread, waiting, isRunning, failure, dismissed,
  isActive, authRequired, activeRuns, notice, finished, assistant, hidden, flags, getAgent, childUnread, rowClass, actions,
}: Pick<Session, 'id' | 'kind' | 'cwd' | 'agentIds' | 'agentId' | 'pinned' | 'archivedAt' | 'clientSource'> & {
  needsPreview: boolean;
  reconnecting: boolean;
  refusal: boolean;
  agent?: RegisteredAgent;
  displayName: string;
  title: string;
  preview: string;
  lastAt: Date;
  time: string;
  unread: number;
  waiting: boolean;
  isRunning: boolean;
  failure: boolean;
  dismissed: boolean;
  isActive: boolean;
  authRequired: boolean;
  activeRuns?: BackgroundTask[];
  notice?: RowNotice;
  finished: boolean;
  assistant?: AssistantPresence;
  hidden: boolean;
  flags?: SessionFlags;
  getAgent: ConversationListProps['getAgent'];
  childUnread?: number;
  rowClass: string;
  actions: { current: RowActions };
}) {
  const { t, locale } = useTranslation();
  const sessionRuns = isRunning ? activeRuns?.filter(run => run.sessionId === id) : undefined;
  const activity = isRunning ? sessionRuns?.find(run => run.activity === 'approval')?.activity
    ?? sessionRuns?.[0]?.activity ?? 'idle' : undefined;
  const needsReply = notice === 'question' || notice === 'decision' ? notice : undefined;
  const progress = !assistant || reconnecting ? undefined : assistant.members ? 'running' :
    assistant.delivered && !activity ? 'finished' : undefined;
  const phase = waiting || activity === 'approval' ? 'approval' : needsReply ?? assistant?.phase ?? progress ??
    (reconnecting ? 'reconnecting' : activity ?? (refusal ? undefined : failure ? 'failed' :
      finished ? 'finished' : dismissed && notice === 'failed' ? undefined : notice));
  return (
    <ConversationHoverRow className={`${rowClass}${isActive ? ' is-active' : ''}`}
      preview={{
        title, updated: lastAt, cwd,
        text: preview,
        url: needsPreview
          ? `/api/sessions/${encodeURIComponent(id)}/preview` : undefined,
        fallback: isRunning ? t('chat.status.turnRunning') : undefined,
      }}
      data-assistant-coordinating={assistant && assistant.members > 1 && phase === 'running' || undefined}
      data-conversation-item={id} onContextMenu={event => actions.current.onConversationMenu(id, event)}>
      <div role="button"
        tabIndex={0}
        aria-current={isActive ? 'true' : undefined}
        aria-haspopup="menu"
        onClick={() => {
          // 点开即清掉「手动未读」标记，否则红点会一直挂着
          setManuallyUnread(id, false);
          actions.current.onSelect(id);
        }}
        onKeyDown={e => {
          if (e.target === e.currentTarget && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
            actions.current.onConversationMenu(id, e);
          } else if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            e.currentTarget.click();
          }
        }}
        className="tc-task-row flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[inherit] px-2.5 py-2"
      >
        <ActivityAvatar phase={phase}>
        {/* 头像悬停出名片：扫列表时想确认「这是谁」不必点进会话。
            未注册的 Agent（后端已下线）没有资料可看，就不挂名片。 */}
        {isAssistantChat(id) ? (
          <ClabAvatar name={title} />
        ) : kind === 'group' ? (
          // 群聊没有单一 Agent。A115：换成 GroupAvatar；2026-11-12 起
          // 渲染链是 自定义图片 > 预设 > 成员拼贴（最多九位）> 兜底图标，
          // 图片与预设读 sessionFlags，成员按 agentIds 反查注册表。
          <GroupAvatar
            sessionId={id}
            avatar={flags?.avatar}
            image={flags?.avatarImage}
            members={groupAvatarMembersOf(agentIds, getAgent)}
            activeMembers={sessionRuns?.flatMap(run => run.agentId && run.activity !== 'approval' ? [run.agentId] : [])}
          />
        ) : agent ? (
          <AgentHoverCard agent={agent}>
            <AgentAvatar
              id={agent.id}
              name={displayName}
              icon={agent.icon}
              src={agent.logoUrl}
              color={agent.color}
              showStatus={(!phase && !refusal) || (!!activity && phase === activity && activity !== 'approval')}
              availability={isActive && authRequired ? 'needs-auth' : undefined}
              statusView={isActive && authRequired ? undefined : agentStatusViewOf(agent)}
            />
          </AgentHoverCard>
        ) : (
          <AgentAvatar id={agentId} name={displayName} />
        )}
        {unread > 0 && <span className="tc-unread-count text-caption tabular-nums" data-unread-count={unread}
          aria-label={t('chat.history.unreadCount', { count: unread })} role="img">
          {unread > 99 ? '99+' : unread}
        </span>}
        </ActivityAvatar>

        <div className="min-w-0 flex-1">
          <div className="tc-conversation-row-heading flex items-baseline gap-2">
            <span
              className="tc-sidebar-row-title truncate text-body font-medium leading-[1.3]"
            >
              {title}
            </span>
            {!!childUnread && <ChildUnread count={childUnread} summary />}
            {/* 置顶标记：不标的话用户看不出「这条为什么排在最上面」 */}
            {pinned && (
              <Pin
                size={11}
                className="shrink-0"
                style={{ color: 'var(--td-text-color-placeholder)' }}
                aria-label={t('chat.history.pinned')}
              />
            )}
            {assistant?.offer && !isActive && !hidden && <AssistantIdea key={assistant.offer} id={assistant.offer} />}
            <span
              className="tc-conversation-row-time ml-auto shrink-0 text-caption tabular-nums"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {time}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-2">
            {waiting || activity === 'approval' ? (
              <span
                className="truncate text-caption font-normal"
                data-permission-waiting={id}
                style={{ color: 'var(--td-warning-color)' }}
                title={waiting ? preview : t('chat.tasks.approval')}
              >
                {waiting ? preview : t('chat.tasks.approval')}
              </span>
            ) : assistant && (assistant.count || progress) ? (
              <AssistantPreview state={assistant} />
            ) : needsReply || reconnecting ? (
              <span className="truncate text-caption text-[var(--td-warning-color-active)]" data-waiting-preview={phase}>
                {t(needsReply === 'question' ? 'chat.busy.question' : needsReply === 'decision' ? 'chat.busy.decision' : 'chat.status.reconnecting')}
              </span>
            ) : phase === 'finished' ? (
              <span className="truncate text-caption text-[var(--td-success-color-active)]" data-finished-preview>
                {t('chat.busy.done')}
              </span>
            ) : assistant?.offer && !isActive && !activity && !failure ? (
              <AssistantPreview state={assistant} />
            ) : activity ? (
              <>
                <RunningPreview key={activity} phase={activity} run={oldestProgress(sessionRuns ?? [])} />
                <span className="ml-auto shrink-0 text-secondary tabular-nums empty:hidden" title={t('chat.speed.estimate')} data-live-tps>
                  {formatTps(totalTps(sessionRuns ?? []))}
                </span>
              </>
            ) : (
              <>
                {clientSource && <span data-client-source={clientSource}
                  className="shrink-0 text-caption text-[var(--td-text-color-secondary)]">
                  {locale === 'en' ? 'Via ' : '来自 '}{clientSource}
                </span>}
                <ConversationSummary title={title} text={preview} />
              </>
            )}
          </div>
        </div>
      </div>
      <ConversationRowActions pinned={pinned} archived={!!archivedAt} running={isRunning}
        onPin={pinned => actions.current.onPinConversation(id, pinned)} onArchive={archived => actions.current.onArchiveConversation(id, archived)} />
    </ConversationHoverRow>
  );
});

/** 按需处理的状态优先，每个会话只出现在一个分区。 */
export function ConversationList({
  archivedOnly: showArchived = false,
  unreadReplies,
  assistantInbox,
  assistantPresence,
  childHub: childTree,
  sessions,
  currentSessionId,
  authRequired = false,
  selectedArchiveKey,
  libraryRevision,
  initialScope = { agent: '', project: '' },
  initialQuery = '',
  onBackToProject,
  runningIds,
  activeRuns,
  getAgent,
  onNewTask,
  firstAction,
  onOpenSchedules,
  onOpenKnowledgeSearch,
  onOpenLocalConversation,
  onCloseLocalConversation,
  onAddContacts,
  onSelect,
  onConversationMenu,
  onPinConversation,
  onArchiveConversation,
  onUpdateLocal,
  compact = false,
  hidden = false,
  onStartGroup,
}: ConversationListProps) {
  // 导航和菜单依赖当前路由及会话列表。行只在点击时读取最新回调。
  const rowActions = useRef({ onSelect, onConversationMenu, onPinConversation, onArchiveConversation });
  useLayoutEffect(() => {
    rowActions.current = { onSelect, onConversationMenu, onPinConversation, onArchiveConversation };
  }, [onSelect, onConversationMenu, onPinConversation, onArchiveConversation]);
  const [keyword, setKeyword] = useState(initialQuery);
  const selectedSession = sessions.find(item=>item.id === currentSessionId);
  const [scope, setScope] = useState(initialScope);
  useEffect(() => {
    setScope(prev => (prev.agent === initialScope.agent && prev.project === initialScope.project)
      ? prev
      : { agent: initialScope.agent, project: initialScope.project });
  }, [initialScope.agent, initialScope.project]);
  const [view, setView] = useState<ConversationView>(selectedArchiveKey ? 'local' : 'chats');
  const showLocalHistory = !showArchived && view === 'local';
  const archivedQuery = showArchived ? '1' : '0';
  const hasActiveSessions = sessions.some(session => !session.archivedAt);
  useEffect(() => {
    if (currentSessionId) setView('chats');
    else if (selectedArchiveKey) setView('local');
  }, [currentSessionId, selectedArchiveKey]);
  const [dimensions, setDimensions] = useState<{ view: ConversationView; agents: string[]; projects: string[] }>();
  const filterOptions = dimensions?.view === view ? dimensions : undefined;
  const query = keyword.trim();
  const status = useOrganizer();
  const stages = useMemo(() => new Map(status?.items.map(item => [item.id, item])), [status]);
  const memberships = useMemo(() => remoteSections(status), [status]);

  const [folded, setFolded] = useState<Map<string, boolean>>(() => new Map());

  const fleet = useFleetList(query, scope, showArchived, showLocalHistory, memberships);
  const remoteSessions = useMemo(() => fleet.hosts.flatMap(h => h.data?.sessions ?? []), [fleet.hosts]);
  const hasFilters = Boolean(query || scope.agent || scope.project);
  const resultKey = JSON.stringify([view, query, scope.agent, scope.project]);
  const [localResults, setLocalResults] = useState<{
    key: string; rows: LocalConversation[]; offset: number; hasMore: boolean; pending: boolean; error: string | null;
  } | null>(null);
  const archiveRequest = useRef<AbortController | null>(null);
  const results = fleet.local && localResults?.key === resultKey ? localResults : null;
  const localConversations = results?.rows ?? [];
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [archiveRevision, setArchiveRevision] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    const path = `/api/library/stats?archived=${archivedQuery}${showLocalHistory ? '&localHistory=1' : ''}`;
    void api.get(path, { signal: abort.signal }).then(async res => {
      if (!res.ok) return;
      const stats = await res.json();
      if (!abort.signal.aborted) setDimensions({
        view,
        agents: (stats.byAgent ?? []).map((row: { agent: string }) => row.agent),
        projects: (stats.projects ?? []).map((row: { project_dir: string }) => row.project_dir),
      });
    }).catch(() => {});
    return () => abort.abort();
  }, [archiveRevision, libraryRevision, view, archivedQuery, showLocalHistory]);

  const loadArchivePage = useCallback(async (offset: number) => {
    archiveRequest.current?.abort();
    const abort = new AbortController();
    archiveRequest.current = abort;
    const existingRows = (previous: typeof localResults) => offset > 0 && previous?.key === resultKey ? previous.rows : [];
    setLocalResults(previous => ({
      key: resultKey, rows: existingRows(previous), offset, hasMore: false, pending: true, error: null,
    }));
    try {
      const params = new URLSearchParams({ archive: '1', includePreview: '1', archived: archivedQuery,
        limit: String(ARCHIVE_LIST_PAGE_SIZE + 1), offset: String(offset) });
      if (showLocalHistory) params.set('localHistory', '1');
      if (scope.agent) params.set('agent', scope.agent);
      if (scope.project) params.set('project', scope.project);
      if (query) { params.set('q', query); params.set('searchMessages', '1'); }
      const response = await api.get(`/api/library/conversations?${params}`, { signal: abort.signal });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error || '读取本机会话失败');
      const page: LocalConversation[] = Array.isArray(result.conversations) ? result.conversations : [];
      const nextRows = page.slice(0, ARCHIVE_LIST_PAGE_SIZE)
        .filter(row => Boolean(row.archived) === showArchived);
      if (abort.signal.aborted) return;
      setLocalResults(previous => ({
        key: resultKey,
        rows: [...new Map([...existingRows(previous), ...nextRows].map(row => [row.conv_key, row])).values()],
        offset: offset + Math.min(page.length, ARCHIVE_LIST_PAGE_SIZE),
        hasMore: page.length > ARCHIVE_LIST_PAGE_SIZE,
        pending: false,
        error: null,
      }));
    } catch (err) {
      if (abort.signal.aborted) return;
      setLocalResults(previous => ({
        key: resultKey,
        rows: existingRows(previous),
        offset,
        hasMore: false,
        pending: false,
        error: err instanceof Error ? err.message : '读取本机会话失败',
      }));
    }
  }, [query, scope.agent, scope.project, resultKey, archivedQuery, showLocalHistory, showArchived]);

  useEffect(() => {
    if (!fleet.local) return;
    const timer = setTimeout(() => void loadArchivePage(0), query ? 250 : 0);
    return () => { clearTimeout(timer); archiveRequest.current?.abort(); };
  }, [query, loadArchivePage, archiveRevision, libraryRevision, fleet.local]);

  const importLocalConversations = async () => {
    setSyncing(true);
    setSyncError(null);
    try {
      const params = new URLSearchParams({ conversations: '1' });
      if (scope.project) params.set('project', scope.project);
      const response = await api.post('/api/library/sync?' + params);
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error || '导入本机会话失败');
      setArchiveRevision(value => value + 1);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : '导入本机会话失败');
    } finally {
      setSyncing(false);
    }
  };
  /** 「+」的下拉菜单是否打开（发起群聊 / 重新探测） */
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const flags = useSessionFlags();
  const childUnread = useMemo(() => {
    const counts = new Map<string, number>();
    const totals = new Map<string, number>();
    for (const node of childTree.nodes) {
      if (node.kind !== 'delegated') continue;
      const count = unreadReplies.get(node.id)?.count ?? (flags[node.id]?.unread ? 1 : 0);
      if (!count) continue;
      counts.set(node.id, count);
      // A pinned session has its own top-level row, outside the parent's tree.
      const seen = new Set<string>();
      let child = childTree.byId.get(node.id);
      while (child && !child.pinned && !seen.has(child.id)) {
        seen.add(child.id);
        totals.set(child.parentId, (totals.get(child.parentId) ?? 0) + count);
        child = childTree.byId.get(child.parentId);
      }
    }
    return { counts, totals };
  }, [childTree.nodes, childTree.byId, unreadReplies, flags]);
  const childHub = { ...childTree, onMenu: onConversationMenu, unread: childUnread };
  const { t, locale } = useTranslation();
  const permissionItems = usePermissionSnapshot().items;
  const finished = useFinishedTurns();
  const attention = useMemo(() => {
    const states = new Map<string, RowNotice>();
    for (const row of assistantInbox.pending) {
      if (row.host) continue;
      if (row.type === 'research') states.set(row.item.sessionId, 'decision');
      if (row.type !== 'notice') continue;
      const { sessionId, kind } = row.item;
      if (kind === 'question') states.set(sessionId, kind);
      if ((kind === 'failed' || kind === 'interrupted') && !states.has(sessionId)) states.set(sessionId, kind);
    }
    return states;
  }, [assistantInbox.pending]);
  /** Agent 备注（本地别名，见 agentRemarks.ts） */
  const remarks = useAgentRemarks();
  const nestChildren = !showArchived && !showLocalHistory && !hasFilters && fleet.local;
  const canHover = useMediaQuery('(hover: hover)');
  const childRows = childHub.byId;
  const [topicsExpanded, setTopicsExpanded] = useState(false);
  const topics = useMemo(() => {
    if (!nestChildren || !sessions.some(s=>s.id === ASSISTANT_SESSION_ID && !s.archivedAt)) return [];
    return sessions.filter(s=>isAssistantTopic(s.id) && !s.archivedAt && !s.pinned)
      .sort((a,b) => Number(runningIds.includes(b.id)) - Number(runningIds.includes(a.id)) ||
        Number(!!unreadReplies.get(b.id)) - Number(!!unreadReplies.get(a.id)) ||
        (b.updatedAt ?? b.createdAt).getTime() - (a.updatedAt ?? a.createdAt).getTime());
  }, [sessions, nestChildren, runningIds, unreadReplies]);
  const shownTopics = topicsExpanded ? topics : topics.filter((s,i) => i < 3 || s.id === currentSessionId);
  const hiddenUnread = topics.filter(s => !shownTopics.includes(s)).reduce((sum,s) => sum + (unreadReplies.get(s.id)?.count ?? 0),0);
  const childMatches = useMemo(()=>{
    if (showArchived || showLocalHistory || !fleet.local || !query) return [];
    const visible = new Set(sessions.filter(s=>!s.archivedAt && matchesConversationProject(scope.project,s.cwd)).map(s=>s.id));
    const term = query.toLocaleLowerCase();
    return childHub.nodes.filter(n=>n.kind!=='delegated' && visible.has(n.sessionId) &&
      (!scope.agent || conversationAgent(n.agentId)===scope.agent) &&
      [n.title,n.memberName,n.agentId].some(text=>text?.toLocaleLowerCase().includes(term)));
  },[childHub.nodes,query,scope,sessions,showArchived,showLocalHistory,fleet.local]);
  const skipped = useSkippedFailures();
  const items = useMemo(() => {
    if (showLocalHistory || !fleet.local) return [];
    const keywordText = keyword.trim().toLocaleLowerCase();
    const running = new Set(runningIds);
    const roots = new Set(sessions.filter(s=>!s.archivedAt).map(s=>s.id));
    const waitingBySession = new Map<string, PendingPermission>();
    for (const item of permissionItems) {
      if (item.state !== 'pending') continue;
      const previous = waitingBySession.get(item.sessionId);
      if (!previous || item.receivedAt < previous.receivedAt) waitingBySession.set(item.sessionId, item);
    }

    return sessions
      .filter(session => Boolean(session.archivedAt) === showArchived)
      .filter(session => {
        if (isAssistantTopic(session.id) && !session.pinned && nestChildren && roots.has(ASSISTANT_SESSION_ID)) return false;
        const child=childRows.get(session.id);
        if (!nestChildren || !child || child.kind!=='delegated' || session.pinned || child.pinned) return true;
        return !roots.has(child.parentId);
      })
      .map(session => {
        const agent = getAgent(session.agentId);
        const lastMessage = session.messages[session.messages.length - 1];
        const reply = unreadReplies.get(session.id);
        const unread = reply?.count ?? (flags[session.id]?.unread ? 1 : 0);
        const newer = reply && (!lastMessage || (lastMessage.id !== reply.messageId &&
          new Date(reply.at) > lastMessage.timestamp));
        const lastAt = newer ? new Date(reply.at) : lastMessage?.timestamp ?? session.updatedAt ?? session.createdAt;

        const memberNames = (session.agentIds ?? [])
          .map(id => getAgent(id)?.name)
          .filter(Boolean);
        const displayName =
          session.kind === 'group'
            ? flags[session.id]?.remark || session.title || memberNames.join('、') || '群聊'
            : remarks[session.agentId ?? ''] || agent?.name || t('chat.newSession');
        const title = session.id === ASSISTANT_SESSION_ID ? session.title || ASSISTANT_SESSION_TITLE
          : session.kind === 'group' || isAutoSessionTitle(session.title) || session.title === agent?.name
            ? displayName : session.title;
        const waiting = waitingBySession.get(session.id);
        const isRunning = running.has(session.id);
        const stage = stages.get(session.id)?.stage;
        const section = showArchived ? 5 : waiting ? 0 : isRunning ? 1 : stage === 'later' ? 6 : stage === 'done' ? 7
          : session.pinned ? 2 : session.sidebarSection ? 3 : 4;
        const sectionName = section === 3 ? session.sidebarSection : undefined;
        const dismissed = !newer && !!lastMessage && skipped[session.id] === lastMessage.id && !!chatFailureOf(lastMessage);
        const failure = !dismissed && !newer && lastMessage && chatFailureOf(lastMessage);
        const native = !lastMessage && !newer && session.previewFailure
          ? { kind: session.previewFailure, reason: session.preview ?? '' } : failure && failure.native;
        const lastContent = newer ? conversationExcerpt(reply.preview || t('chat.image.generated'))
          : lastMessage ? conversationExcerpt(lastMessage.content) || (lastMessage.images?.length ? t('chat.image.generated') : '')
          : session.preview ?? '';
        const preview = waiting
          ? t('permission.list.waiting', { detail: permissionWaitingDetail(waiting.request) })
          : dismissed ? conversationExcerpt(lastTurn(session.messages)?.prompt.content ?? '')
          : native ? nativeFailureText(native, t)
          : failure
            ? t(failure.kind === 'auth' ? (agent?.kind === 'http' || agent?.apiKeyOnly ? 'status.needs-key' : 'status.needs-auth') : 'chat.error.callFailed')
            : lastContent;

        return { session, agent, displayName, title, preview, lastAt, unread, waiting, isRunning, failure, dismissed, section, sectionName };
      })
      .filter(({ title, displayName, preview, agent, session }) => {
        const ids = session.agentIds?.length ? session.agentIds : [session.agentId];
        return (!scope.agent || ids.some(id => conversationAgent(id) === scope.agent)) &&
          matchesConversationProject(scope.project, session.cwd) &&
          [title, displayName, preview, agent?.name, session.title, session.cwd, session.sidebarSection].some(text => text?.toLocaleLowerCase().includes(keywordText));
      })
      .sort((a, b) => showArchived
        ? (b.session.archivedAt ?? '').localeCompare(a.session.archivedAt ?? '')
        : a.section - b.section || (a.sectionName ?? '').localeCompare(b.sectionName ?? '') || b.lastAt.getTime() - a.lastAt.getTime());
  }, [sessions, getAgent, unreadReplies, keyword, flags, remarks, permissionItems, runningIds, t, locale, scope, showArchived, showLocalHistory, fleet.local, stages, nestChildren, childRows, skipped]);

  const grouped = useMemo(() => {
    type Block = { key: string; section: number; name?: string; local: typeof items; peers: typeof fleet.groups };
    const sections = new Map<string, Block>();
    const block = (section: number, name?: string) => {
      const key = JSON.stringify([section, name]);
      if (!sections.has(key)) sections.set(key, { key, section, name, local: [], peers: [] });
      return sections.get(key)!;
    };
    for (const item of items) block(item.section, item.sectionName).local.push(item);
    const standard = fleet.groups.map(({ host, rows }) => {
      const bySection = new Map<string, typeof rows>();
      const remaining = rows.filter(row => {
        const name = !showArchived && memberships.get(refKey({ host: host.id, id: row.id }));
        if (!name || row.priority < 3) return true;
        if (!bySection.has(name)) bySection.set(name, []);
        bySection.get(name)!.push(row);
        return false;
      });
      for (const [name, rows] of bySection) block(3, name).peers.push({ host, rows });
      return { host, rows: remaining };
    });
    const blocks = [...sections.values()].sort((a, b) => a.section - b.section || (a.name ?? '').localeCompare(b.name ?? ''));
    return { standard, blocks };
  }, [items, fleet.groups, memberships, showArchived]);

  const motionOrder = JSON.stringify(grouped.blocks.map(({ key, section, local }) => [
    key, !hasFilters && (folded.get(key) ?? section >= 6), local.map(row => row.session.id),
  ]));
  const listRef = useConversationMotion(motionOrder, resultKey, !!hidden || showLocalHistory);
  const rowClass = showArchived ? 'tc-list-item mb-0.5 flex min-w-0 items-center gap-2 pr-2' : 'tc-list-item tc-conversation-row mb-0.5';

  return (
    <div
      data-conversation-panel={showArchived ? undefined : true}
      data-archived-chats={showArchived || undefined}
      className={`${hidden ? 'hidden' : 'flex'} flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={showArchived ? undefined : {
        backgroundColor: 'var(--tc-surface-chrome)',
        width: compact ? undefined : 'var(--tc-sidebar-width)',
        borderRadius: 'var(--tc-column-radius)',
      }}
    >
      <header
        className={showArchived ? 'relative flex items-center gap-2 pb-2' : `${SEARCH_ROW_CLASS} relative shrink-0`}
        style={showArchived ? undefined : {
          backgroundColor: 'var(--tc-surface-chrome)',
          borderBottom: '1px solid var(--tc-divider)',
          borderRadius: 'var(--tc-column-radius) var(--tc-column-radius) 0 0',
        }}
      >
        {onBackToProject && (
          <button type="button" onClick={onBackToProject} title={t('chat.actions.backChats')} aria-label={t('chat.actions.backChats')}
            className="grid size-8 shrink-0 place-items-center rounded-md text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-hover-chrome)]">
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
        )}
        <div className={`tc-sidebar-search ${SEARCH_PILL_CLASS} !gap-1.5 !pr-1`}>
          {showArchived ? <Search size={SEARCH_ICON_SIZE} className="shrink-0" aria-hidden="true" /> :
          <button type="button" className="tc-icon-btn size-8 shrink-0" aria-label={t('chat.globalSearch')}
            title={t('chat.globalSearch') + ' (Ctrl+K)'} aria-keyshortcuts="Control+K Meta+K"
            onClick={() => runQuickAction('search', keyword)}>
            <Search size={SEARCH_ICON_SIZE} aria-hidden="true" />
          </button>}
          <input
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            placeholder={t(showArchived ? 'settings.archiveSearch' : 'chat.tasks.search')}
            aria-label={t(showArchived ? 'settings.archiveSearch' : 'chat.tasks.search')}
            className="min-w-0 flex-1 bg-transparent text-body-lg leading-[22px] outline-none"
            style={{ color: 'var(--td-text-color-primary)' }}
          />
          <ConversationFilters scope={scope} onChange={setScope}
            agents={[...(filterOptions?.agents ?? []), ...sessions.flatMap(session => (session.agentIds?.length ? session.agentIds : [session.agentId]).map(id => conversationAgent(id))), ...remoteSessions.flatMap(s => s.agents.map(id => conversationAgent(id)))]}
            projects={[...(filterOptions?.projects ?? []), ...sessions.map(session => session.cwd ?? ''), ...remoteSessions.map(s => s.cwd ?? '')]}
            getAgent={getAgent} />
        </div>
        {/* A45：这个「+」不再直接跳到新对话页，而是先出菜单（发起群聊 /
            重新探测）—— 需求「点加号弹窗，再选发起群聊」。
            z-30 与通讯录那颗「+」同因同治：要压住下面那层点外关闭的透明遮罩，
            否则菜单打开后按钮自己被遮住，点第二下关不掉。 */}
        {showArchived ? (
          <button type="button" className="tc-btn-secondary h-9 shrink-0 px-2.5 text-body" data-organize-chats
            title={t('organize.title')} aria-label={t('organize.title')}
            onClick={() => openOrganizer(undefined, undefined, true)}>
            <ListChecks size={16} aria-hidden="true" /><span>{t('organize.title')}</span>
          </button>
        ) : <div className="relative z-30 shrink-0">
          <button
            type="button"
            onClick={() => setAddMenuOpen(v => !v)}
            title="新建"
            aria-label="新建"
            aria-expanded={addMenuOpen}
            data-conversation-add
            className={`relative z-30 ${ROUND_ADD_CLASS}`}
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <Plus size={ADD_ICON_SIZE} />
          </button>

          {addMenuOpen && (
            <>
              {/* 透明遮罩：点外面收起 */}
              <div className="fixed inset-0 z-20" onClick={() => setAddMenuOpen(false)} />
              <div
                className="tc-glass tc-pop-in absolute right-0 top-full z-30 mt-1 w-[168px] overflow-hidden rounded-xl py-1 shadow-popup"
                data-conversation-add-menu
              >
                <button
                  type="button"
                  onClick={() => {
                    setAddMenuOpen(false);
                    setView('chats');
                    onNewTask();
                  }}
                  className={MENU_ITEM_CLASS}
                  style={{ color: 'var(--td-text-color-primary)' }}
                >
                  <SquarePen size={14} />
                  {t('chat.newSession')}
                </button>
                <button type="button" className={MENU_ITEM_CLASS} data-open-task-board
                  onClick={() => { setAddMenuOpen(false); runQuickAction('task-board'); }}>
                  <ListChecks size={14} />{locale === 'en' ? 'Task board' : '任务看板'}
                </button>
                <button type="button" className={MENU_ITEM_CLASS} data-dispatch-task
                  onClick={() => { setAddMenuOpen(false); runQuickAction('dispatch', ''); }}>
                  <Send size={14} />{locale === 'en' ? 'Dispatch task' : '派发任务'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddMenuOpen(false);
                    onStartGroup();
                  }}
                  className={MENU_ITEM_CLASS}
                  style={{ color: 'var(--td-text-color-primary)' }}
                  data-start-group
                >
                  <MessagesSquare size={14} />
                  {t('chat.history.startGroup')}
                </button>
                <button type="button" className={MENU_ITEM_CLASS}
                  onClick={() => { setAddMenuOpen(false); onOpenSchedules(); }}>
                  {t('sched.title')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddMenuOpen(false);
                    onAddContacts();
                  }}
                  className={MENU_ITEM_CLASS}
                  style={{ color: 'var(--td-text-color-primary)' }}
                  data-add-contacts
                >
                  <RefreshCw size={14} />
                  {t('chat.history.probe')}
                </button>
                <button type="button" className={MENU_ITEM_CLASS}
                  onClick={() => { setAddMenuOpen(false); onOpenKnowledgeSearch(scope, query); }}>
                  <BookOpenText size={14} /> {t('chat.history.knowledge')}
                </button>
              </div>
            </>
          )}
        </div>}
      </header>
      {!showArchived && <div role="group" aria-label={t('chat.history.views')}
        className="flex shrink-0 items-center gap-1 px-3 py-2">
        {CONVERSATION_VIEWS.map(({ id, label }) => (
          <button type="button" key={id} aria-pressed={view === id}
            onClick={() => {
              if (id === view) return;
              if (selectedArchiveKey) onCloseLocalConversation();
              setView(id);
            }}
            className={`min-h-8 min-w-0 flex-1 truncate rounded-md px-1 py-1 text-secondary transition-colors ${view === id
              ? 'bg-[var(--tc-fill-selected)] font-medium text-[var(--td-text-color-primary)]'
              : 'text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-fill-hover)]'}`}>
            {t(label)}
          </button>
        ))}
        {!showLocalHistory && <button type="button" className="tc-icon-btn size-8 shrink-0" data-organize-chats
          title={t('organize.title')} aria-label={t('organize.title')} onClick={() => openOrganizer(undefined, undefined, showArchived)}>
          <ListChecks size={16} aria-hidden="true" />
        </button>}
      </div>}
      {firstAction && !showLocalHistory && !hasFilters && <div className="flex shrink-0 px-3 pb-2">
        <button type="button" className="tc-btn-brand w-full min-w-0" data-first-task onClick={firstAction.run}>
          <span className="truncate">{firstAction.label}</span>
        </button>
      </div>}
      <ConversationFilterChips scope={scope} onChange={setScope} />
      {!showLocalHistory && <FleetFilter list={fleet} />}
      {showLocalHistory && (
        <div className="flex shrink-0 px-3 pb-1">
          <button type="button" disabled={syncing} onClick={() => void importLocalConversations()}
            className="flex min-h-8 items-center gap-1.5 rounded-md px-2 py-1 text-secondary font-medium text-[var(--td-text-color-primary)] ring-1 ring-inset ring-[var(--tc-divider)] hover:bg-[var(--tc-fill-hover)] disabled:opacity-60">
            <Download size={14} aria-hidden="true" />
            {t(syncing ? 'chat.history.importing' : 'chat.history.import')}
          </button>
        </div>
      )}

      {/* 列表。搜索框已在栏头里，这里不再需要 sticky 那一层 */}
      <div ref={listRef} className={showArchived ? 'relative min-w-0 pb-3' : 'relative min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-1'}>
        {showLocalHistory && <ExternalActivity onOpen={onOpenLocalConversation} />}
        {syncing && <p role="status" className="sr-only">{t('chat.history.importing')}</p>}
        {syncError && <p role="alert" className="mx-2.5 my-2 text-caption text-[var(--td-error-color)]">{syncError}</p>}
        <FleetSessions list={{ ...fleet, groups: grouped.standard }} />
        {nestChildren && <PinnedChildren hub={childHub}/>}
        {!!childMatches.length && <ChildMatches hub={childHub} items={childMatches}/>}
        {!fleet.local && !fleet.matches && <p className="px-2.5 py-3 text-body">{t('chat.tasks.noResults')}</p>}
        {!fleet.matches && showArchived && items.length === 0 && localConversations.length === 0 && results && !results.pending && !results.error && <p className="mx-2.5 my-3 text-body text-[var(--td-text-color-secondary)]">
          {t(hasFilters ? 'chat.history.archivedNoMatches' : 'chat.history.archivedEmpty')}
        </p>}
        {showLocalHistory && localConversations.length === 0 && results && !results.pending && !results.error && !syncing && (
          <p className="mx-2.5 my-3 text-body text-[var(--td-text-color-secondary)]">
            {t(hasFilters ? 'chat.history.noMatches' : 'chat.history.importHint')}
          </p>
        )}
        {grouped.blocks.length === 0 ? (!showArchived && !childMatches.length && !fleet.matches && view === 'chats' && localConversations.length === 0 && results && !results.pending && !results.error && (
          <div
            className="mx-1 mt-3 rounded-xl border px-4 py-6 text-center"
            style={{
              borderColor: 'var(--tc-divider)',
              backgroundColor: 'var(--td-bg-color-container)',
            }}
          >
            <p
              className="text-body-lg font-medium"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              {t(!hasActiveSessions ? 'chat.tasks.empty' : 'chat.tasks.noResults')}
            </p>
            <p className="mt-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {!hasActiveSessions ? t('chat.tasks.emptyHint', { action: t('chat.newSession') }) : t('chat.tasks.searchHint')}
            </p>
          </div>
        )
        ) : (
          grouped.blocks.map(({ key, section, name, local, peers }) => {
            const deferred = section === 6 || section === 7;
            const titleText = showArchived ? t('nav.chats') : name ?? (deferred
              ? t(section === 6 ? 'organize.later' : 'organize.done')
              : t(section === 4 ? TASK_SECTIONS[3] : TASK_SECTIONS[section]));
            const collapsed = !hasFilters && (folded.get(key) ?? deferred);
            const count = local.length + peers.reduce((n, peer) => n + peer.rows.length, 0);
            const canFold = !!name || deferred;
            return <Fragment key={key}>
              <h2 className="tc-task-section min-w-0" data-organizer-section={name}
                data-task-section={section === 4 ? TASK_SECTIONS[3] : section < 3 ? TASK_SECTIONS[section] : undefined}>
                {canFold ? <button type="button" className="flex h-7 min-w-0 flex-1 items-center gap-1 text-left"
                  aria-expanded={!collapsed} disabled={hasFilters} title={titleText}
                  onClick={() => setFolded(previous => new Map(previous).set(key, !collapsed))}>
                  <ChevronRight size={14} className={collapsed ? 'shrink-0' : 'shrink-0 rotate-90'} aria-hidden="true" />
                  <span className="truncate">{titleText}</span><span className="text-caption">{count}</span>
                </button> : titleText}
                {name && <button type="button" className="tc-icon-btn size-8" title={t('organize.editSection')}
                  aria-label={t('organize.editSection')} onClick={() => openOrganizer(undefined, name, showArchived)}>
                  <Ellipsis size={14} aria-hidden="true" /></button>}
              </h2>
              {!collapsed && peers.length > 0 && <FleetSessions list={{ ...fleet, groups: peers }} />}
              {local.map(({ session, agent, displayName, title, preview, lastAt, unread, waiting, isRunning, failure, dismissed }) => {
                const isActive = session.id === currentSessionId;
                if (collapsed && !isActive) return null;
                const refusal = session.kind === 'direct' && (session.messages.length
                  ? failure && failure.native && openCodeRefusalOnly(session.messages.at(-1)?.blocks)
                  : session.previewFailure);
                const meta = stages.get(session.id);
                return <Fragment key={session.id}>
                {deferred && <div className="flex items-center justify-between gap-1 pl-2.5 text-caption text-[var(--td-text-color-secondary)]">
                  <span className="truncate">{meta?.due ? new Date(meta.due).toLocaleString(locale === 'en' ? 'en' : 'zh-CN')
                    : meta?.reason === 'idle' ? t('organize.idleReason') : meta?.reason === 'merged' ? t('organize.merged')
                    : meta?.reason === 'closed' ? t('organize.closed') : t('organize.done')}</span>
                  <button type="button" className="tc-btn-secondary shrink-0" onClick={() =>
                    void organize({ action: 'wake', refs: [{ host: 'local', id: session.id }] })
                      .catch(() => MessagePlugin.error(t('organize.failed')))}>{t('organize.wake')}</button>
                </div>}
                <ConversationBranch parent={session.id} hub={nestChildren ? childHub : undefined} hover={canHover}>
                  <SessionRow id={session.id} kind={session.kind} cwd={session.cwd} agentId={session.agentId}
                    agentIds={session.agentIds} pinned={session.pinned} archivedAt={session.archivedAt} clientSource={session.clientSource}
                    needsPreview={!preview && !session.messages.length && !session.isLocal && session.messageCount !== 0}
                    reconnecting={isRunning && !!session.messages.at(-1)?.reconnecting} refusal={!!refusal}
                    agent={agent} displayName={displayName} title={title} preview={preview}
                    lastAt={lastAt} time={formatTime(lastAt)} unread={unread} waiting={!!waiting} isRunning={isRunning}
                    failure={!!failure} dismissed={dismissed} isActive={isActive} authRequired={isActive && authRequired}
                    activeRuns={isRunning ? activeRuns : undefined} notice={attention.get(session.id)} finished={finished.has(session.id)}
                    assistant={session.id === ASSISTANT_SESSION_ID && !showArchived ? assistantPresence : undefined}
                    hidden={hidden} flags={flags[session.id]} getAgent={getAgent} rowClass={rowClass} actions={rowActions}
                    childUnread={nestChildren && canHover ? childUnread.totals.get(session.id) : undefined} />
                </ConversationBranch>
                {session.id === ASSISTANT_SESSION_ID && topics.length > 0 && <div data-assistant-topics
                  className="ml-7 mb-1 border-l border-[var(--tc-edge-strong)] pl-2">
                  {shownTopics.map(topic => {
                    const unreadCount = unreadReplies.get(topic.id)?.count ?? 0;
                    const pending = attention.get(topic.id);
                    const running = runningIds.includes(topic.id);
                    const approval = permissionItems.some(item => item.sessionId === topic.id && item.state === 'pending') ||
                      activeRuns?.some(run => run.sessionId === topic.id && run.activity === 'approval');
                    const status = approval || pending === 'question' || pending === 'decision'
                      ? (locale === 'en' ? 'Needs you' : '等你处理')
                      : pending === 'failed' ? (locale === 'en' ? 'Blocked' : '遇到阻碍')
                      : running ? (locale === 'en' ? 'Running' : '进行中') : '';
                    return <button type="button" key={topic.id} data-assistant-topic={topic.id}
                      className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-body hover:bg-[var(--tc-fill-hover)] aria-current:bg-[var(--tc-fill-selected)]"
                      aria-current={topic.id === currentSessionId ? 'true' : undefined} title={topic.title}
                      onContextMenu={event => onConversationMenu(topic.id,event)}
                      onClick={() => { setManuallyUnread(topic.id,false); onSelect(topic.id); }}>
                      <MessagesSquare size={14} className="shrink-0 text-[var(--td-text-color-secondary)]" aria-hidden="true"/>
                      <span className="min-w-0 flex-1 truncate">{topic.title}</span>
                      {status && <span className="shrink-0 text-caption text-[var(--td-text-color-secondary)]">{status}</span>}
                      {unreadCount > 0 && <span className="tc-unread-count text-caption">{unreadCount}</span>}
                    </button>;
                  })}
                  {topics.length > 3 && <button type="button" className="flex h-7 items-center gap-2 px-2 text-secondary text-[var(--td-text-color-secondary)]"
                    aria-expanded={topicsExpanded} onClick={()=>setTopicsExpanded(old=>!old)}>
                    <ChevronRight size={14} className={topicsExpanded ? 'rotate-90' : ''} aria-hidden="true" />
                    {topicsExpanded ? (locale === 'en' ? 'Collapse' : '收起') : (locale === 'en' ? 'All chats' : '全部对话') + ' ' + topics.length}
                    {!!hiddenUnread && <span className="tc-unread-count">{hiddenUnread}</span>}
                  </button>}
                </div>}
                </Fragment>;
              })}
            </Fragment>;
          })
        )}
        {localConversations.length > 0 && (
          <section data-local-conversations>
            {!showLocalHistory && <h2 className="tc-task-section">{t('chat.history.local')}</h2>}
            {localConversations.map(conversation => {
              const agentId = conversationAgent(conversation.agent, conversation.source);
              const agent = getAgent(agentId);
              const agentName = agent?.name ?? conversationAgentLabel(agentId);
              const updatedAt = conversation.updated_at ? new Date(conversation.updated_at) : null;
              const title = historyTitle(conversation.title, false, t('chat.history.untitled'));
              const selected = conversation.conv_key === selectedArchiveKey;
              const flagId = `library:${conversation.conv_key}`;
              return (
                <ConversationHoverRow key={conversation.conv_key} className={`${rowClass}${selected ? ' is-active' : ''}`}
                  preview={{
                    title, updated: updatedAt ?? conversation.created_at, cwd: conversation.project_dir,
                    text: conversation.preview ?? undefined,
                    url: conversation.preview == null ? `/api/library/conversations/${encodeURIComponent(conversation.conv_key)}/preview` : undefined,
                  }}
                  data-local-conversation={conversation.conv_key} onContextMenu={event => onConversationMenu(conversation.conv_key, event, conversation)}>
                  <button type="button"
                    aria-current={selected ? 'true' : undefined}
                    aria-haspopup="menu"
                    onClick={() => {
                      if (flags[flagId]?.unread) setManuallyUnread(flagId, false);
                      onOpenLocalConversation(conversation.conv_key);
                    }}
                    onKeyDown={event => {
                      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                        onConversationMenu(conversation.conv_key, event, conversation);
                      }
                    }}
                    className="tc-task-row flex w-full min-w-0 items-center gap-2.5 rounded-[inherit] px-2.5 py-2 text-left"
                  >
                    <AgentAvatar
                      id={agentId}
                      name={agentName}
                      icon={agent?.icon ?? agentId}
                      src={agent?.logoUrl}
                      color={agent?.color}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="tc-conversation-row-heading flex items-baseline gap-2">
                        <span className="tc-sidebar-row-title truncate text-body font-medium leading-[1.3]">
                          {title}
                        </span>
                        {!!conversation.pinned && <Pin size={11} className="shrink-0 text-[var(--td-text-color-secondary)]" aria-label={t('chat.history.pinned')} />}
                        {conversation.archived === 0 && flags[flagId]?.unread && <span className="size-2 shrink-0 rounded-full bg-[var(--td-error-color)]" aria-label={t('chat.history.unread')} />}
                        {updatedAt && Number.isFinite(updatedAt.getTime()) && (
                          <time dateTime={updatedAt.toISOString()} className="tc-conversation-row-time ml-auto shrink-0 text-caption tabular-nums text-[var(--td-text-color-placeholder)]">
                            {formatTime(updatedAt)}
                          </time>
                        )}
                      </span>
                      <span className="mt-0.5 flex items-center gap-2">
                        <ConversationSummary title={title} text={conversation.preview} />
                      </span>
                    </span>
                  </button>
                  <ConversationRowActions pinned={!!conversation.pinned} archived={!!conversation.archived}
                    onPin={pinned => onUpdateLocal(conversation.conv_key, { pinned })}
                    onArchive={archived => onUpdateLocal(conversation.conv_key, { archived })} />
                </ConversationHoverRow>
              );
            })}
          </section>
        )}
        {results?.pending && <p role="status" className="mx-2.5 my-2 text-caption text-[var(--td-text-color-secondary)]">{t('chat.history.localLoading')}</p>}
        {results?.error && <p role="alert" className="mx-2.5 my-2 text-caption text-[var(--td-error-color)]">{results.error}</p>}
        {results && (results.hasMore || results.error) && (
          <button type="button" onClick={() => void loadArchivePage(results.offset)}
            className="mx-2.5 my-1 inline-flex min-h-8 items-center text-secondary text-[var(--td-text-color-secondary)] hover:underline"
            data-load-more-conversations>
            {t(results.error ? 'chat.history.retry' : 'chat.history.loadMore')}
          </button>
        )}
      </div>
      {!hidden && !showArchived && <SidebarQuota currentAgent={selectedSession?.agentId} model={selectedSession?.model} />}
    </div>
  );
}

/** IM 风格的时间：今天只显示时分，昨天显示「昨天」，更早显示月/日 */function formatTime(date: Date): string {
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return '昨天';
  }

  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}
