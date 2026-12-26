import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  BellOff,
  MessagesSquare,
  RefreshCw,
  Download,
  SquarePen,
} from 'lucide-react';
import { AgentAvatar } from './AgentAvatar';
import { ClabAvatar } from './ClabAvatar';
import { AgentHoverCard } from './AgentHoverCard';
import { ParticleStatusOrb } from './ParticleStatusOrb';
import { GroupAvatar, groupAvatarMembersOf } from './UserAvatar';
import type { ConversationMenuTrigger, LocalConversation, LocalConversationPatch } from './ConversationActions';
import { ConversationRowActions } from './ConversationRowActions';
import { ChildBranches, ChildMatches, PinnedChildren, type ChildHub } from './ChildChats';
import { chatFailureOf } from '../utils/chatFailure';
import { NewGroupDialog, type CreateGroup } from './NewGroupDialog';
import type { GroupAssistantBinding } from './GroupReplyOwnerSelect';
import { MENU_ITEM_CLASS } from './menuItem';
import {
  SEARCH_PILL_CLASS,
  SEARCH_ROW_CLASS,
  ROUND_ADD_CLASS,
  SEARCH_ICON_SIZE,
  ADD_ICON_SIZE,
} from './columnHeader';
import {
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
import { agentStatusViewOf, availabilityLabelOf, type RegisteredAgent, type Session } from '../types';
import { isAutoSessionTitle } from '../../shared/session-title';
import { api } from '../api';
import { conversationAgent, conversationAgentLabel, matchesConversationProject } from '../../shared/conversation-agent';
import { ConversationFilterChips, ConversationFilters, type ConversationScope } from './ConversationFilters';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE } from '../../shared/assistant-session';

const LAST_READ_KEY = 'clab:lastRead';
const ARCHIVE_LIST_PAGE_SIZE = 30;
const CONVERSATION_VIEWS = [
  { id: 'chats', label: 'nav.chats' },
  { id: 'local', label: 'chat.history.local' },
  { id: 'archived', label: 'chat.history.archived' },
] as const;
type ConversationView = (typeof CONVERSATION_VIEWS)[number]['id'];
const TASK_SECTIONS = [
  'chat.tasks.approval',
  'chat.tasks.running',
  'chat.tasks.pinned',
  'chat.tasks.recent',
] as const;

/**
 * 「正在跑」角标的 Canvas 实例预算（2026-11-18 粒子状态行落地）。
 *
 * 每条正在跑的会话挂一颗 16px 星轨粒子环（12 颗稀疏粒子 + 局部亮弧）。
 * Canvas 2D 单实例很便宜，但极端情况下列表可能
 * 同时出现 N 条并行会话 —— 为把同屏动画实例的 CPU/GPU 开销钉住，
 * **Canvas 实例 ≤4**：按列表顺序取前 4 条，其后的会话降级为 CSS 旋转圆环
 * （ParticleStatusOrb 的 degrade 形态，同尺寸同令牌色，只丢粒子质感）。
 * 排前的通常是用户正看着的会话；消息列的 24px 主环全屏唯一，不占这份预算。
 */
const CANVAS_ORB_BUDGET = 4;

/** 读取「上次已读时间」表，用于算未读红点 */
export function readLastReadMap(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(LAST_READ_KEY) || '{}');
  } catch {
    return {};
  }
}

/** 标记某个会话已读 */
export function markSessionRead(sessionId: string): void {
  try {
    const map = readLastReadMap();
    map[sessionId] = new Date().toISOString();
    localStorage.setItem(LAST_READ_KEY, JSON.stringify(map));
  } catch {
    /* localStorage 不可用时静默忽略 */
  }
}

interface ConversationListProps {
  childHub: ChildHub;
  sessions: Session[];
  currentSessionId: string | null;
  authRequired?: boolean;
  selectedArchiveKey: string | null;
  libraryRevision: number;
  initialScope?: ConversationScope;
  initialQuery?: string;
  onBackToProject?: () => void;
  /**
   * 正在跑的会话 id（a142 的 runningIds，useChat 按「每会话一轮」记录）。
   * 命中的会话在预览行首挂一颗 16px 星轨粒子环角标（2026-11-19 降噪改版），
   * 让「哪个 Agent 还在干活」不点进会话也一眼可见。
   */
  runningIds: string[];
  getAgent: (id: string | undefined) => RegisteredAgent | undefined;
  onNewTask: () => void;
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
  /** 「发起群聊」弹窗的成员池：通讯录里的全部 Agent */
  agents: RegisteredAgent[];
  /** 「发起群聊」弹窗里「选择一个已有群」的数据源 */
  groups: Session[];
  /** 建群：把勾选到的成员 id 交给上层（与通讯录建群同一条路径） */
  onCreateGroup: CreateGroup;
  groupAssistant?: GroupAssistantBinding;
  /** 建群弹窗里点已有群：直接进那个群 */
  onSelectGroup: (sessionId: string) => void;
}

/** 按需处理的状态优先，每个会话只出现在一个分区。 */
export function ConversationList({
  childHub,
  sessions,
  currentSessionId,
  authRequired = false,
  selectedArchiveKey,
  libraryRevision,
  initialScope = { agent: '', project: '' },
  initialQuery = '',
  onBackToProject,
  runningIds,
  getAgent,
  onNewTask,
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
  agents,
  groups,
  onCreateGroup,
  groupAssistant,
  onSelectGroup,
}: ConversationListProps) {
  const [keyword, setKeyword] = useState(initialQuery);
  const [scope, setScope] = useState(initialScope);
  useEffect(() => {
    setScope(prev => (prev.agent === initialScope.agent && prev.project === initialScope.project)
      ? prev
      : { agent: initialScope.agent, project: initialScope.project });
  }, [initialScope.agent, initialScope.project]);
  const [view, setView] = useState<ConversationView>(selectedArchiveKey ? 'local' : 'chats');
  const showArchived = view === 'archived';
  const showLocalHistory = view === 'local';
  const archivedQuery = showLocalHistory ? undefined : showArchived ? '1' : '0';
  const selectedIsArchived = sessions.some(session => session.id === currentSessionId && session.archivedAt);
  const hasActiveSessions = sessions.some(session => !session.archivedAt);
  useEffect(() => {
    if (currentSessionId) setView(selectedIsArchived ? 'archived' : 'chats');
  }, [selectedIsArchived, currentSessionId]);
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
    const path = archivedQuery === undefined ? '/api/library/stats' : `/api/library/stats?archived=${archivedQuery}`;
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
  }, [archiveRevision, libraryRevision, view, archivedQuery]);

  const loadArchivePage = useCallback(async (offset: number) => {
    archiveRequest.current?.abort();
    const abort = new AbortController();
    archiveRequest.current = abort;
    const existingRows = (previous: typeof localResults) => offset > 0 && previous?.key === resultKey ? previous.rows : [];
    setLocalResults(previous => ({
      key: resultKey, rows: existingRows(previous), offset, hasMore: false, pending: true, error: null,
    }));
    try {
      const params = new URLSearchParams({ archive: '1',
        limit: String(ARCHIVE_LIST_PAGE_SIZE + 1), offset: String(offset) });
      if (archivedQuery !== undefined) params.set('archived', archivedQuery);
      if (scope.agent) params.set('agent', scope.agent);
      if (scope.project) params.set('project', scope.project);
      if (query) { params.set('q', query); params.set('searchMessages', '1'); }
      const response = await api.get(`/api/library/conversations?${params}`, { signal: abort.signal });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error || '读取本机会话失败');
      const page: LocalConversation[] = Array.isArray(result.conversations) ? result.conversations : [];
      const nextRows = page.slice(0, ARCHIVE_LIST_PAGE_SIZE)
        .filter(row => archivedQuery === undefined || (archivedQuery === '1' ? row.archived !== 0 : row.archived === 0));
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
  }, [query, scope.agent, scope.project, resultKey, archivedQuery]);

  useEffect(() => {
    if (!fleet.local) return;
    const timer = setTimeout(() => void loadArchivePage(0), query ? 250 : 0);
    return () => { clearTimeout(timer); archiveRequest.current?.abort(); };
  }, [query, loadArchivePage, archiveRevision, libraryRevision, fleet.local]);

  const importLocalConversations = async () => {
    setSyncing(true);
    setSyncError(null);
    try {
      const response = await api.post('/api/library/sync?conversations=1');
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
  /** 发起群聊弹窗是否打开 */
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  /** 免打扰 / 手动标记未读（本地标记，见 sessionFlags.ts） */
  const flags = useSessionFlags();
  const lastRead = useMemo(() => readLastReadMap(), [sessions, currentSessionId, flags]);
  const { t, locale } = useTranslation();
  const permissionItems = usePermissionSnapshot().items;
  /** Agent 备注（本地别名，见 agentRemarks.ts） */
  const remarks = useAgentRemarks();
  const nestChildren = !showArchived && !showLocalHistory && !hasFilters && fleet.local;
  const childRows = childHub.byId;
  const childMatches = useMemo(()=>{
    if (showArchived || showLocalHistory || !fleet.local || !query) return [];
    const visible = new Set(sessions.filter(s=>!s.archivedAt && matchesConversationProject(scope.project,s.cwd)).map(s=>s.id));
    const term = query.toLocaleLowerCase();
    return childHub.nodes.filter(n=>n.kind!=='delegated' && visible.has(n.sessionId) &&
      (!scope.agent || conversationAgent(n.agentId)===scope.agent) &&
      [n.title,n.memberName,n.agentId].some(text=>text?.toLocaleLowerCase().includes(term)));
  },[childHub.nodes,query,scope,sessions,showArchived,showLocalHistory,fleet.local]);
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
        const child=childRows.get(session.id);
        if (!nestChildren || !child || child.kind!=='delegated' || session.pinned || child.pinned) return true;
        return !roots.has(child.parentId);
      })
      .map(session => {
        const agent = getAgent(session.agentId);
        const lastMessage = session.messages[session.messages.length - 1];
        const lastAt = lastMessage?.timestamp
          ? new Date(lastMessage.timestamp)
          : (session.updatedAt ?? session.createdAt);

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
        const failure = lastMessage && chatFailureOf(lastMessage);
        const lastContent = lastMessage?.content?.trim() ?? '';
        const preview = waiting
          ? t('permission.list.waiting', { detail: permissionWaitingDetail(waiting.request) })
          : failure
            ? t(failure.kind === 'auth' ? (agent?.kind === 'http' || agent?.apiKeyOnly ? 'status.needs-key' : 'status.needs-auth') : 'chat.error.callFailed')
            : lastContent === title.trim() ? '' : lastContent;

        const muted = !!flags[session.id]?.muted;
        const readAt = lastRead[session.id];
        // 手动「标记未读」优先于已读时间：它就是为了让人回头再看一眼
        const unread =
          !!flags[session.id]?.unread ||
          (session.id !== currentSessionId &&
            session.messages.length > 0 &&
            (!readAt || new Date(readAt) < lastAt));

        return { session, agent, displayName, title, preview, lastAt, unread, muted, waiting, isRunning, section, sectionName };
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
  }, [sessions, getAgent, lastRead, currentSessionId, keyword, flags, remarks, permissionItems, runningIds, t, scope, showArchived, showLocalHistory, fleet.local, stages, nestChildren, childRows]);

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

  /** 本屏吃到 Canvas 预算的「正在跑」会话（见上方 CANVAS_ORB_BUDGET 注释） */
  const canvasOrbIds = (() => {
    const ids = new Set<string>();
    for (const item of items) {
      if (ids.size >= CANVAS_ORB_BUDGET) break;
      if (item.isRunning && !item.waiting) ids.add(item.session.id);
    }
    return ids;
  })();

  return (
    <div
      data-conversation-panel
      className={`${hidden ? 'hidden' : 'flex'} flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        backgroundColor: 'var(--tc-surface-chrome)',
        width: compact ? undefined : 'var(--tc-sidebar-width)',
        borderRadius: 'var(--tc-column-radius)',
      }}
    >
      <header
        className={`${SEARCH_ROW_CLASS} relative shrink-0`}
        style={{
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
          <button type="button" className="tc-icon-btn size-8 shrink-0" aria-label={t('chat.globalSearch')}
            title={t('chat.globalSearch') + ' (Ctrl+K)'} aria-keyshortcuts="Control+K Meta+K"
            onClick={() => runQuickAction('search', keyword)}>
            <Search size={SEARCH_ICON_SIZE} aria-hidden="true" />
          </button>
          <input
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            placeholder={t('chat.tasks.search')}
            aria-label={t('chat.tasks.search')}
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
        <div className="relative z-30 shrink-0">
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
                <button type="button" className={MENU_ITEM_CLASS} data-dispatch-task
                  onClick={() => { setAddMenuOpen(false); runQuickAction('dispatch', ''); }}>
                  <Send size={14} />{locale === 'en' ? 'Dispatch task' : '派发任务'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddMenuOpen(false);
                    setGroupDialogOpen(true);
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
        </div>
      </header>
      <div role="group" aria-label={t('chat.history.views')}
        className="flex shrink-0 items-center gap-1 px-3 py-2">
        {CONVERSATION_VIEWS.map(({ id, label }) => (
          <button type="button" key={id} aria-pressed={view === id}
            onClick={() => {
              if (id === view) return;
              if (selectedArchiveKey) onCloseLocalConversation();
              setView(id);
            }}
            className={`min-h-8 flex-1 rounded-md px-1.5 py-1 text-secondary transition-colors ${view === id
              ? 'bg-[var(--tc-fill-selected)] font-medium text-[var(--td-text-color-primary)]'
              : 'text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-fill-hover)]'}`}>
            {t(label)}
          </button>
        ))}
        {!showLocalHistory && <button type="button" className="tc-icon-btn size-8 shrink-0" data-organize-chats
          title={t('organize.title')} aria-label={t('organize.title')} onClick={() => openOrganizer(undefined, undefined, showArchived)}>
          <ListChecks size={16} aria-hidden="true" />
        </button>}
      </div>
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
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-1">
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
        {grouped.blocks.length === 0 ? (!childMatches.length && !fleet.matches && view === 'chats' && localConversations.length === 0 && results && !results.pending && !results.error && (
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
              {t(!hasActiveSessions ? 'chat.tasks.emptyHint' : 'chat.tasks.searchHint')}
            </p>
          </div>
        )
        ) : (
          grouped.blocks.map(({ key, section, name, local, peers }) => {
            const deferred = section === 6 || section === 7;
            const titleText = showArchived ? t('chat.history.archived') : name ?? (deferred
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
                {name && <button type="button" className="tc-icon-btn size-7" title={t('organize.editSection')}
                  aria-label={t('organize.editSection')} onClick={() => openOrganizer(undefined, name, showArchived)}>
                  <Ellipsis size={14} aria-hidden="true" /></button>}
              </h2>
              {!collapsed && peers.length > 0 && <FleetSessions list={{ ...fleet, groups: peers }} />}
              {local.map(({ session, agent, displayName, title, preview, lastAt, unread, muted, waiting, isRunning }) => {
                const isActive = session.id === currentSessionId;
                if (collapsed && !isActive) return null;
                const agentLabel = displayName === title ? '' : displayName;
                const previewText = preview === title ? '' : preview;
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
                <div className={`tc-list-item tc-conversation-row mb-0.5${isActive ? ' is-active' : ''}`}
                  data-conversation-item={session.id} onContextMenu={event => onConversationMenu(session.id, event)}>
                  <div role="button"
                    tabIndex={0}
                    aria-current={isActive ? 'true' : undefined}
                    aria-haspopup="menu"
                    onClick={() => {
                      // 点开即清掉「手动未读」标记，否则红点会一直挂着
                      setManuallyUnread(session.id, false);
                      markSessionRead(session.id);
                      onSelect(session.id);
                    }}
                    onKeyDown={e => {
                      if (e.target === e.currentTarget && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
                        onConversationMenu(session.id, e);
                      } else if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        e.currentTarget.click();
                      }
                    }}
                    className="tc-task-row flex w-full cursor-pointer items-center gap-2.5 rounded-[inherit] px-2.5 py-2"
                  >
                    {/* 头像悬停出名片：扫列表时想确认「这是谁」不必点进会话。
                        未注册的 Agent（后端已下线）没有资料可看，就不挂名片。 */}
                    {session.id === ASSISTANT_SESSION_ID ? (
                      <ClabAvatar name={title} />
                    ) : session.kind === 'group' ? (
                      // 群聊没有单一 Agent。A115：换成 GroupAvatar；2026-11-12 起
                      // 渲染链是 自定义图片 > 预设 > 成员拼贴（最多九位）> 兜底图标，
                      // 图片与预设读 sessionFlags，成员按 agentIds 反查注册表。
                      <GroupAvatar
                        avatar={flags[session.id]?.avatar}
                        image={flags[session.id]?.avatarImage}
                        members={groupAvatarMembersOf(session.agentIds, getAgent)}
                      />
                    ) : agent ? (
                      <AgentHoverCard agent={agent}>
                        <AgentAvatar
                          id={agent.id}
                          name={displayName}
                          icon={agent.icon}
                          src={agent.logoUrl}
                          color={agent.color}
                          availability={isActive && authRequired ? 'needs-auth' : agent.status.availability}
                        />
                      </AgentHoverCard>
                    ) : (
                      <AgentAvatar id={session.agentId} name={displayName} />
                    )}

                    <div className="min-w-0 flex-1">
                      <div className="tc-conversation-row-heading flex items-baseline gap-2">
                        <span
                          className="tc-sidebar-row-title truncate text-body font-medium leading-[1.3]"
                          title={title}
                        >
                          {title}
                        </span>
                        {/* 置顶标记：不标的话用户看不出「这条为什么排在最上面」 */}
                        {session.pinned && (
                          <Pin
                            size={11}
                            className="shrink-0"
                            style={{ color: 'var(--td-text-color-placeholder)' }}
                            aria-label={t('chat.history.pinned')}
                          />
                        )}
                        <span
                          className="tc-conversation-row-time ml-auto shrink-0 text-caption tabular-nums"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          {formatTime(lastAt)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-2">
                        {/* 「正在跑」角标：16px 星轨粒子环（12 颗稀疏尺寸）。
                            超出 CANVAS_ORB_BUDGET 的并发会话降级为 CSS 旋转圆环，
                            注释见上方 canvasOrbIds。纯状态指示，title 即无障碍名。 */}
                        {isRunning && !waiting && (
                          <ParticleStatusOrb
                            state="working"
                            size={16}
                            degrade={!canvasOrbIds.has(session.id)}
                            title={t('chat.status.turnRunning')}
                          />
                        )}
                        {waiting ? (
                          <span
                            className="truncate text-caption font-normal"
                            data-permission-waiting={session.id}
                            style={{ color: 'var(--td-warning-color)' }}
                            title={preview}
                          >
                            {preview}
                          </span>
                        ) : (
                          <span
                            className="truncate text-caption font-normal"
                            style={{ color: 'var(--td-text-color-secondary)' }}
                          >
                            {agentLabel}{previewText && <span className={agentLabel ? 'ml-2' : undefined}>{previewText}</span>}
                          </span>
                        )}
                        {/* 未读与免打扰：
                            · 免打扰**不隐藏**未读点，只把它从红色降为灰色 ——
                              原话是「别打扰我」，不是「别让我知道」。
                              隐藏红点等于把消息彻底藏起来，那是「折叠」，不是免打扰。
                            · 静音图标常驻，表示这条会话的提醒是关着的。 */}
                        {(muted || unread) && (
                          <span className="ml-auto flex shrink-0 items-center gap-1">
                            {muted && (
                              <BellOff
                                size={11}
                                style={{ color: 'var(--td-text-color-placeholder)' }}
                                aria-label={t('chat.history.muted')}
                              />
                            )}
                            {unread && (
                              <span
                                className="h-2 w-2 rounded-full"
                                style={{
                                  backgroundColor: muted
                                    ? 'var(--td-text-color-disabled)'
                                    : 'var(--td-error-color)',
                                }}
                                title={t('chat.history.newMessage')}
                              />
                            )}
                          </span>
                        )}
                      </div>
                      {agent && agent.status.availability !== 'ready' && (
                        <span
                          className="mt-1 inline-block text-caption"
                          style={{ color: agentStatusViewOf(agent).color }}
                        >
                          {availabilityLabelOf(agent)}
                        </span>
                      )}
                    </div>
                  </div>
                  <ConversationRowActions pinned={session.pinned} archived={!!session.archivedAt} running={isRunning}
                    onPin={pinned => onPinConversation(session.id, pinned)} onArchive={archived => onArchiveConversation(session.id, archived)} />
                </div>
                {nestChildren && <ChildBranches parent={session.id} hub={childHub}/>}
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
              const project = conversation.project_dir?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
              const updatedAt = conversation.updated_at ? new Date(conversation.updated_at) : null;
              const title = conversation.title || t('chat.history.untitled');
              const selected = conversation.conv_key === selectedArchiveKey;
              const flagId = `library:${conversation.conv_key}`;
              return (
                <div key={conversation.conv_key} className={`tc-list-item tc-conversation-row mb-0.5${selected ? ' is-active' : ''}`}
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
                    className="tc-task-row flex w-full items-center gap-2.5 rounded-[inherit] px-2.5 py-2 text-left"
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
                        <span className="tc-sidebar-row-title truncate text-body font-medium leading-[1.3]" title={title}>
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
                      <span className="mt-0.5 block truncate text-caption text-[var(--td-text-color-secondary)]">
                        {agentName}{project && <span className={agentName ? 'ml-2' : undefined}>{project}</span>}
                      </span>
                    </span>
                  </button>
                  <ConversationRowActions pinned={!!conversation.pinned} archived={!!conversation.archived}
                    onPin={pinned => onUpdateLocal(conversation.conv_key, { pinned })}
                    onArchive={archived => onUpdateLocal(conversation.conv_key, { archived })} />
                </div>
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

      {/* 发起群聊（A45）：左右两栏的建群弹窗，勾完点「完成」直接落到群会话。
          建群本身走的是通讯录那条老路（App.handleCreateGroup），不另开一套。 */}

      <NewGroupDialog
        open={groupDialogOpen}
        agents={agents}
        groups={groups}
        getAgent={getAgent}
        onClose={() => setGroupDialogOpen(false)}
        onCreate={onCreateGroup}
        groupAssistant={groupAssistant}
        onOpenGroup={id => {
          setGroupDialogOpen(false);
          onSelectGroup(id);
        }}
      />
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
