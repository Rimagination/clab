import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Routes, Route, Navigate, matchPath, useNavigate, useParams, useLocation } from 'react-router-dom';
import { v4 as uuidv4 } from 'uuid';
import { MessagePlugin } from 'tdesign-react';
import { getLocale, t } from './i18n';
import { playSound } from './sounds';
import type { QuickAction, QuickActionRequest } from './quickActions';
import type { FileHit } from '../shared/workbench';
import { WorkbenchPalette } from './components/WorkbenchPalette';
import { SolutionComparison } from './components/SolutionComparison';
import { AssistantTaskTree } from './components/AssistantTaskTree';
import { useAssistantPresence } from './components/AssistantPresence';
import { ConversationForwardLinks } from './components/ConversationForwardLinks';
import { ChildDialog, ParentLink, useChildChats } from './components/ChildChats';

import { useTheme } from './hooks/useTheme';
import { useMediaQuery } from './hooks/useMediaQuery';
import { useSessions } from './hooks/useSessions';
import { useModels } from './hooks/useModels';
import { emitCredentialsChanged, subscribeCredentialChanges } from './lib/credentialEvents';
import { useChat } from './hooks/useChat';
import { useReadVisibleReply, useSidebarActivity } from './hooks/useBackgroundTasks';
import { useRunningGroups } from './hooks/useGroupChat';
import { useSessionFlags } from './sessionFlags';
import { useAgentRegistry } from './hooks/useAgentRegistry';
import { useExtensions, useExtensionDetail } from './hooks/useExtensions';
import { isAutoSessionTitle } from '../shared/session-title';
import { asProvenance } from '../shared/provenance';
import { downloadSessionMarkdown, exportSessionToMarkdown, readLibraryConversationMarkdown, readSessionMarkdown } from './utils/exportSession';
import { copyText } from './clipboard';
import { agentEntryAction, type PermissionMode, type CustomAgent, type Session, type Model, type OrchestrationMode, type Project, type AgentModelSource, type AgentSetupSection, type ExtensionKind, type CliConfiguredModel } from './types';

import { NavRail, type NavKey } from './components/NavRail';
import { AttentionInbox, useAttentionInbox } from './components/AttentionInbox';
import { useWorkInbox } from './components/WorkInbox';
import { FleetProvider, useFleet } from './fleet';
import { openOrganizer, useOrganizerSync } from './sessionOrganizer';
import { OrganizerHost } from './components/OrganizerDialog';
import { GuestController, GuestNotice, useGuestList } from './components/GuestSharing';
import { FleetDialogs } from './components/FleetDialogs';
import { AssistantTopics } from './components/AssistantTopics';
import { ASSISTANT_MEMORY_SOURCE, ASSISTANT_SESSION_ID, isAssistantChat } from '../shared/assistant-session';
import { queueAssistantHandoff } from './assistant-handoff';
import { AssistantHandoffContext } from './components/AssistantHandoff';
import { isGroupReplyOwner } from '../shared/group-reply-owner';
import { lastTurn } from '../shared/failed-turn';
import { discussionCandidate } from '../shared/starter-group';
import { firstTaskAgent, firstTaskSetup, isFirstTask, readyForFirstTask, type FirstTaskAction } from './firstTask';
import { contactName } from './types';
import { FeatureDialog } from './components/FeatureDialog';
import { KbReferences } from './components/kb/KbReferences';
import { citedKbIds, KB_PANEL_EVENT, type KbPanelRequest, type KbTrace } from './components/kb/panelEvents';
import { TitleBar } from './components/TitleBar';
import { CursorGlow } from './components/CursorGlow';
import { ConversationList } from './components/ConversationList';
import { chatFailureOf } from './utils/chatFailure';
import { ScheduleManager } from './components/ScheduleDialog';
import { ConversationActions, type ConversationMenuTarget, type ConversationMenuTrigger,
  type LocalConversation, type LocalConversationPatch } from './components/ConversationActions';
import { HandoffDialog, type ForwardRecipient } from './components/HandoffDialog';
import { ContactsPanel } from './components/ContactsPanel';
import { ProjectTaskSwitcher } from './components/ProjectTaskSwitcher';
import { TaskBoard } from './components/TaskBoard';
import { openConversationTool } from './components/ConversationNavigator';
import { ExtensionPanel } from './components/ExtensionPanel';
import { ExtensionDetail } from './components/ExtensionDetail';
import { openNativeActivity } from './components/ExternalActivity';
import { LibraryListPanel, LibraryDetail } from './components/library/LibraryPanel';
import { DEFAULT_MEMORY_VIEW, MemoryListPanel, MemoryDetail, validMemoryView } from './components/memory/MemoryPanel';
import { InsightsDetail } from './components/insights/InsightsPanel';
import { SidebarResizer } from './components/SidebarResizer';
import { EmptyState } from './components/EmptyState';
import { ClabCrabOutline } from './components/ClabCrabOutline';
import { IdCard, Search } from 'lucide-react';
import { AgentDetailPanel } from './components/AgentDetailPanel';
import { ChatHeader } from './components/ChatHeader';
import { ChatMeterButton } from './components/ChatMeterButton';
import { JimengCanvas, JimengCanvasButton } from './components/JimengCanvas';
import { jimengContacts } from '../shared/jimeng';
import type { ComposerDraftExtras } from './components/ChatInput';
import { discardDraftItems } from './draftStorage';
import { LocalConversationComposer, useLocalContinuation } from './components/library/LocalConversationComposer';
import { WorkspacePanel } from './components/WorkspacePanel';
import { GroupSidebarStart } from './components/GroupSidebarStart';
import { ConversationDetailsButton, ConversationPanels } from './components/ConversationPanels';
import { TerminalDrawer } from './components/TerminalDrawer';
import { PullRequestWatchAlerts } from './components/PullRequestWatch';
import { ReturnBrief } from './components/ReturnBrief';
import type { PullRequestWatchItem } from '../shared/pull-request-watch';
import { SessionWorktreeDialog } from './components/SessionWorktreeDialog';
import { hasWorkspaceDraft } from './components/ProjectWorkspaceEditor';
import { matchesConversationProject } from '../shared/conversation-agent';
import { SettingsPage } from './components/SettingsPage';
import { setSessionTitleResolver } from './permissions/permissionStore';
import { bootPref, getAgentDefaultModels, pushPrefs } from './prefs';
import { useNewChatAgent } from './newChatAgent';
import {
  clearPendingWorkspaceRequest,
  hasInAppBrowser,
  openInSystemBrowser,
  WORKSPACE_OPEN_URL_EVENT,
} from './answer/linkRouter';
import type { Message, RegisteredAgent, SessionSwitch } from './types';
import type { GroupSettingsTarget } from './components/GroupSettingsPanel';
import { NewGroupDialog, type CreateGroup } from './components/NewGroupDialog';
import { api } from './api';
import { agentCatalogKey, loadAgentCatalog, probeAgentModel } from './agentModels';

// 扩展审阅与聊天共用同一版入口。窗口打开后即使 dist 被替换，交接也不再依赖旧的脚本地址。
import { ArchivedConversation, ChatPage } from './pages/ChatPage';

type LibraryChange = { key: string; conversation: LocalConversation | null };

function App() {
  useEffect(() => {
    const complete = () => playSound('complete');
    window.addEventListener('clab:turn-finished', complete);
    return () => window.removeEventListener('clab:turn-finished', complete);
  }, []);
  return (
    <FleetProvider><Routes>
      <Route path="/" element={<AppContent />} />
      <Route path="/chat/:sessionId" element={<AppContent />} />
      <Route path="/attention" element={<AppContent />} />
      <Route path="/contacts" element={<AppContent />} />
      <Route path="/chat/:sessionId?/history" element={<LegacyHistoryRedirect />} />
      <Route path="/chat/:sessionId?/knowledge" element={<AppContent />} />
      {/* 独立「项目」页已并入「会话」的项目筛选；旧链接重定向到筛选后的会话列表 */}
      <Route path="/projects" element={<LegacyProjectRedirect />} />
      <Route path="/projects/:projectId" element={<LegacyProjectRedirect />} />
      {/* A164：扩展视图的深链。`/extensions` = 只开列表栏；
          `/extensions/skill/:name` / `/extensions/mcp/:name` = 连详情一起打开。
          kind 放在路径里而不是 query：它和 name 一起才唯一确定一条扩展
          （技能与 MCP 是两个命名空间，同名不冲突）。 */}
      <Route path="/extensions" element={<AppContent />} />
      <Route path="/extensions/:extKind/:extName" element={<AppContent />} />
      <Route path="/library" element={<LegacyHistoryRedirect />} />
      <Route path="/memory" element={<AppContent />} />
      <Route path="/insights" element={<AppContent />} />
      <Route path="/settings" element={<AppContent />} />
    </Routes></FleetProvider>
  );
}

function LegacyHistoryRedirect() {
  const { sessionId } = useParams();
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const key = params.get('conversation');
  let pathname = key ? '/' : sessionId ? `/chat/${encodeURIComponent(sessionId)}` : '/';
  if (key?.startsWith('app:')) {
    pathname = `/chat/${encodeURIComponent(key.slice(4))}`;
    params.delete('conversation');
  } else if (key?.startsWith('paper:')) {
    pathname = '/chat/knowledge';
  }
  return <Navigate to={{ pathname, search: params.size ? `?${params}` : '' }} replace />;
}

/** 旧 `/projects` 链接落到会话列表并带上该项目筛选；带 `task` 的任务链接直接进任务会话工作区。 */
function LegacyProjectRedirect() {
  const { projectId } = useParams<{ projectId?: string }>();
  const { search } = useLocation();
  const [target, setTarget] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const taskId = new URLSearchParams(search).get('task');
    void (async () => {
      let pathname = '/';
      const params = new URLSearchParams();
      try {
        const r = await api.get('/api/projects');
        const j = await r.json();
        const project = (j.projects ?? []).find((p: { id: string }) => p.id === projectId);
        if (taskId) {
          const tr = await api.get(`/api/projects/${encodeURIComponent(projectId)}/tasks`);
          const tj = await tr.json();
          const task = (tj.tasks ?? []).find((item: { id: string }) => item.id === taskId);
          const sessionId = task?.runs?.find((run: { sessionId?: string | null }) => run.sessionId)?.sessionId;
          if (sessionId) {
            pathname = `/chat/${encodeURIComponent(sessionId)}`;
            params.set('fromProject', projectId);
            params.set('task', taskId);
          }
        }
        if (pathname === '/' && project?.path) params.set('project', project.path);
      } catch { /* 项目已不存在或读取失败时回到全部会话 */ }
      if (cancelled) return;
      setTarget(params.size ? `${pathname}?${params}` : pathname);
    })();
    return () => { cancelled = true; };
  }, [projectId, search]);

  if (!projectId) return <Navigate to="/" replace />;
  return target
    ? <Navigate to={target} replace />
    : <div className="flex h-screen w-screen items-center justify-center text-body text-[var(--td-text-color-secondary)]">{t('chat.actions.loadingProjects')}</div>;
}

function AppContent() {
  const navigate = useNavigate();
  const { sessionId: urlSessionId } = useParams<{ sessionId?: string }>();
  /**
   * A164：扩展视图的深链参数。
   *
   * 参数名刻意不叫 `kind` / `name`：`useParams` 返回的是**所有**路由参数的并集，
   * 用这么泛的名字容易和以后别处加的 `:name` 撞上，撞了还查不出来。
   */
  const { extKind: urlExtKind, extName: urlExtName } = useParams<{
    extKind?: string;
    extName?: string;
  }>();
  const location = useLocation();
  const isSettingsPage = location.pathname === '/settings';
  const settingsReturnRef = useRef({ pathname: '/', search: '', hash: '' });
  const settingsReturnIndex = useRef<number | undefined>(undefined);
  const viewLocation = isSettingsPage ? settingsReturnRef.current : location;
  useLayoutEffect(() => {
    if (!isSettingsPage) {
      settingsReturnRef.current = location;
      settingsReturnIndex.current = window.history.state?.idx;
    }
  }, [isSettingsPage, location]);
  const isAttention = viewLocation.pathname === '/attention';
  const section = viewLocation.pathname.split('/')[1];
  const nav: NavKey =
    section === 'attention' || section === 'contacts' ||
    section === 'extensions' || section === 'memory' || section === 'insights' ? section : 'chats';
  const attentionItems = useAttentionInbox();
  const guestList = useGuestList();
  const guestCount = guestList?.shares.reduce((total, s) => total + s.pending, 0) ?? 0;
  const fleet = useFleet();
  const knowledgeRoute = matchPath('/chat/:sessionId?/knowledge', viewLocation.pathname);
  const isKnowledgeSearch = !!knowledgeRoute;
  const knowledgeSessionId = knowledgeRoute?.params.sessionId;
  const closeKnowledgeSearch = useCallback(() => {
    navigate(knowledgeSessionId ? `/chat/${encodeURIComponent(knowledgeSessionId)}` : '/');
  }, [knowledgeSessionId, navigate]);
  /**
   * A164：是不是停在扩展视图。判据是**路径前缀** —— 因为 `/extensions`
   * （没选具体条目）也属于这一栏。
   */
  const isExtensionsPath =
    location.pathname === '/extensions' || location.pathname.startsWith('/extensions/');

  /** 项目列表供右键菜单「移动到项目」和旧项目深链使用，按需拉取。 */
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [, setProjectsError] = useState<string | null>(null);

  const viewParams = new URLSearchParams(viewLocation.search);
  const linkedConversation = viewParams.get('conversation');
  const knowledgeSelected = isKnowledgeSearch ? linkedConversation : null;
  const chatArchiveKey = viewLocation.pathname === '/' ? linkedConversation : null;
  const linkedProject = viewParams.get('project') ?? '';
  const returnProjectId = viewParams.get('fromProject');
  const taskWorkspaceId = viewParams.get('task');
  const returnMemoryView = validMemoryView(viewParams.get('fromMemory'));

  const openKnowledgeResult = useCallback((key: string | null) => {
    if (key === knowledgeSelected) return;
    const params = new URLSearchParams(viewLocation.search);
    if (key) params.set('conversation', key);
    else params.delete('conversation');
    navigate({ pathname: viewLocation.pathname, search: params.size ? `?${params}` : '' });
  }, [knowledgeSelected, navigate, viewLocation.pathname, viewLocation.search]);
  const memorySelected = viewLocation.pathname === '/memory' ? validMemoryView(viewParams.get('view')) : null;
  const openMemoryView = useCallback((key: string) => {
    navigate(`/memory?${new URLSearchParams({ view: key })}`);
  }, [navigate]);

  const fetchProjects = useCallback(async () => {
    setProjectsLoading(true);
    setProjectsError(null);
    try {
      const r = await api.get('/api/projects');
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `读取项目失败（${r.status}）`);
      const list: Project[] = (j.projects ?? []).map((p: any) => ({
        id: p.id,
        path: p.path,
        name: p.name,
        createdAt: p.created_at,
        lastOpenedAt: p.last_opened_at,
        sessionCount: p.sessionCount ?? 0,
        archiveCount: p.archiveCount ?? 0,
        agents: p.agents ?? [],
        managed: p.managed !== false,
        memory: p.memory ?? null,
      }));
      setProjects(list);
    } catch (e: any) {
      setProjectsError(e?.message || '读取项目失败');
    } finally {
      setProjectsLoading(false);
    }
  }, []);
  const detailAgentId = nav === 'contacts' ? viewParams.get('agent') : null;
  const setup = viewParams.get('setup');
  const detailSetup = useMemo<{ section: AgentSetupSection } | undefined>(() =>
    detailAgentId && (setup === 'install' || setup === 'login' || setup === 'key')
    ? { section: setup } : undefined, [detailAgentId, setup]);
  const openAgentDetail = useCallback((agentId: string, section?: AgentSetupSection, draftId?: string) => {
    const params = new URLSearchParams({ agent: agentId });
    if (section) params.set('setup', section);
    if (viewLocation.pathname === '/contacts' && viewLocation.search === `?${params}`) return;
    const contactsListIndex = (location.pathname === '/contacts' && !detailAgentId) || chatArchiveKey
      ? window.history.state?.idx
      : location.state?.contactsListIndex;
    navigate(`/contacts?${params}`, { state: { contactsListIndex, draftId } });
  }, [navigate, detailAgentId, location, viewLocation.pathname, viewLocation.search, chatArchiveKey]);
  const closeAgentDetail = useCallback(() => {
    const from = location.state?.contactsListIndex;
    const current = window.history.state?.idx;
    if (typeof from === 'number' && typeof current === 'number' && current > from) navigate(from - current);
    else navigate('/contacts', { replace: true });
  }, [location.state, navigate]);
  // E-2 / 共性 3：通讯录搜索词与「无匹配」标记的真源上移到 App ——
  // 右侧空态（E-2）要能说「没有匹配的 Agent」并提供「清除搜索」出口，
  // 而搜索框在左栏的 ContactsPanel 里。词与标记都由 ContactsPanel 回传。
  const [contactsKeyword, setContactsKeyword] = useState('');
  const [contactsNoMatch, setContactsNoMatch] = useState(false);

  /* ── A164：扩展（Agent 技能 + MCP 服务）──────────────────────────────
   *
   * 与项目栏同一套结构：列表在 App 层、详情按需拉、选中项进 URL。
   * 详情单独拉（不走列表那份）的理由见 hooks/useExtensions.ts 的文件头 ——
   * 23 条正文一起塞进首屏响应是纯浪费。
   */
  const ext = useExtensions();
  const [selectedExt, setSelectedExt] = useState<{ kind: ExtensionKind; name: string } | null>(
    () =>
      (urlExtKind === 'skill' || urlExtKind === 'mcp') && urlExtName
        ? { kind: urlExtKind, name: urlExtName }
        : null
  );
  const extDetail = useExtensionDetail(selectedExt?.kind ?? null, selectedExt?.name ?? null);
  /** 详情组件按需重拉的入口，避免在依赖数组里写 `extDetail`（每次渲染都是新对象） */
  const reloadExtDetail = extDetail.reload;
  const reloadExtList = ext.load;
  const removeExtension = ext.remove;
  const runExtImport = ext.runImport;
  const toggleExtEnabled = ext.toggleEnabled;
  const toggleExtKindEnabled = ext.toggleKindEnabled;

  /**
   * A77：右侧工作区文件面板是否展开。
   *
   * 持久化到 localStorage：它是**布局偏好**，不是会话状态。用户收起它
   * 通常是「这块屏幕不够宽」，下次开应用不该又自己弹回来。
   *
   * 读的时候包 try：隐私模式 / 禁用存储时 localStorage 会抛，而这是
   * 首屏渲染路径上的一次读取 —— 为它崩掉整个应用不值得。
   */
  const [workspaceOpen, setWorkspaceOpen] = useState<boolean>(() => {
    // A135：服务端注入的那份优先（打包态每次启动换端口 ⇒ localStorage 归零）
    const injected = bootPref('workspaceOpen');
    if (injected !== undefined) return injected;
    try {
      return localStorage.getItem('clab.workspace-open') === '1';
    } catch {
      return false;
    }
  });
  const [focusedWorkspaceSession, setFocusedWorkspaceSession] = useState<string | null>(null);
  const [hiddenWorkspaceForDraft, setHiddenWorkspaceForDraft] = useState<string>();

  const setWorkspaceVisibility = useCallback((open: boolean) => {
    setWorkspaceOpen(open);
    try {
      localStorage.setItem('clab.workspace-open', open ? '1' : '0');
    } catch {
      /* 服务端偏好仍会保存。 */
    }
    pushPrefs({ workspaceOpen: open });
  }, []);

  /**
   * 左侧列表栏是否收起（标题栏的侧栏开关）。
   *
   * 与 `workspaceOpen` 同一条链：**服务端偏好是事实来源**，localStorage 只是
   * 镜像（打包态每次启动换端口，按源隔离的 localStorage 会归零，见 A135）。
   * 缺键 = 展开，所以既有用户的界面不变。
   *
   * 这里存的是**用户意愿**；当前页能不能真的收起由下面的 `canCollapseSidebar`
   * 决定（通讯录 / 项目 / 扩展没有选中项时收起，主区那句「从左侧选一个…」
   * 就指向一块被藏起来的列表 —— 那是记录过的死路）。
   */
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    const injected = bootPref('sidebarCollapsed');
    if (injected !== undefined) return injected;
    try {
      return localStorage.getItem('clab.sidebar-collapsed') === '1';
    } catch {
      return false;
    }
  });

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed(prev => {
      const next = !prev;
      try {
        localStorage.setItem('clab.sidebar-collapsed', next ? '1' : '0');
      } catch {
        /* 服务端偏好仍会保存。 */
      }
      pushPrefs({ sidebarCollapsed: next });
      return next;
    });
  }, []);

  // Hooks
  const { preference, setPreference } = useTheme();
  /**
   * 单栏模式（窄屏）。
   *
   * 阈值 900：再窄下去「导航条 64 + 列表 272 + 内容」里内容区只剩 560 上下，
   * 消息气泡和输入框都会被挤成细条。到这条线以下就改成「列表与内容二选一」，
   * 用标题栏左侧的返回键回列表 —— 这是 IM 在手机上的标准行为。
   */
  const compact = useMediaQuery('(max-width: 899px)');
  const { models, modelProvenance, modelsLoading, modelsError, selectedModel, setSelectedModel, fetchModels } = useModels();
  const registry = useAgentRegistry(nav === 'contacts');
  // HTTP entries provide models for chats and settings. The address book lists Agent runtimes.
  const contactAgents = useMemo(() => registry.agents.filter(agent => agent.kind !== 'http'), [registry.agents]);
  const hiddenContactAgents = useMemo(() => registry.hiddenAgents.filter(agent => agent.kind !== 'http'), [registry.hiddenAgents]);
  const probeAgentOne = registry.probeOne;
  /**
   * A177：单 Agent 探测 + 扩展矩阵重算。
   *
   * 探测结束后只重拉扩展列表（重新计算「可分发目标」），**不再触发任何探测**。
   * 这是 A177 的一条硬约束：矩阵刷新属于展示重算，不允许顺手把全量探测跑一遍。
   */
  const handleProbeAgent = useCallback(
    async (agentId: string) => {
      const result = await probeAgentOne(agentId);
      if (result) void reloadExtList();
      return result;
    },
    [probeAgentOne, reloadExtList]
  );
  const { runs: activeRuns, unread: incoming, markRead, sessionRevision } = useSidebarActivity();
  const {
    sessions,
    setSessions,
    currentSessionId,
    setCurrentSessionId,
    currentSession,
    deletedInOtherWindow,
    sessionModels,
    fetchSessions,
    loadSessionMessages,
    deleteSession,
    saveConversation,
    updateSessionModel,
    addSessionSwitch,
    addSession,
    updateSession,
    updateSessionMessages,
    setSessionPinned,
    setSessionReasoningEffort,
    setSessionPermissionMode,
    setSessionCwd,
    clearSessionMessages,
    isMessagesLoaded,
    messageLoadFailures,
  } = useSessions(registry.grouped.ready.filter(discussionCandidate).length >= 2, sessionRevision);
  const personalAssistant = sessions.find(session => session.id === ASSISTANT_SESSION_ID);
  const groupAssistant = {
    name: personalAssistant?.title || t('chat.groupReply.assistant'),
    agentId: personalAssistant?.agentId,
    model: personalAssistant?.model,
    reasoningEffort: personalAssistant?.reasoningEffort,
    agentName: personalAssistant?.agentId ? registry.getAgent(personalAssistant.agentId)?.name ?? personalAssistant.agentId : undefined,
  };
  const [conversationMenu, setConversationMenu] = useState<ConversationMenuTarget | null>(null);
  const [forwardSource, setForwardSource] = useState<{ id: string; messageId?: string }>();
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  const closeGroupDialog = useCallback(() => setGroupDialogOpen(false), []);
  const [agentSwitchSession, setAgentSwitchSession] = useState<string>();
  const [modelSwitchSession, setModelSwitchSession] = useState<string>();
  const switchingSessionRef = useRef<string | undefined>(undefined);
  const modelSwitchingRef = useRef<string | undefined>(undefined);
  const viewedSessionRef = useRef(currentSessionId);
  viewedSessionRef.current = currentSessionId;
  const forwardingSession = sessions.find(session => session.id === forwardSource?.id);
  const [libraryChange, setLibraryChange] = useState<{ revision: number; change?: LibraryChange }>({ revision: 0 });
  const libraryChannel = useRef<BroadcastChannel | null>(null);
  const closeConversationMenu = useCallback(() => setConversationMenu(null), []);
  // 列表在触发菜单时读取最新处理器。按 sessions 缓存会让它与路由回调交替引用旧的渲染上下文。
  const openConversationMenu: ConversationMenuTrigger = (id, event, source) => {
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    const rect = event.currentTarget.getBoundingClientRect();
    const pointer = 'clientX' in event && (event.clientX !== 0 || event.clientY !== 0);
    const local = source && 'conv_key' in source ? source : undefined;
    const child = source && 'kind' in source ? source : undefined;
    if (child?.kind === 'delegated' && !sessions.some(session => session.id === id)) void fetchSessions();
    setConversationMenu({ id, x: pointer ? event.clientX : rect.left + 12, y: pointer ? event.clientY : rect.bottom, local, child });
  };

  const applyLibraryChange = useCallback((change: LibraryChange) => {
    setLibraryChange(current => ({ revision: current.revision + 1, change }));
  }, []);
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('clab:library-conversations');
    libraryChannel.current = channel;
    channel.onmessage = event => applyLibraryChange(event.data as LibraryChange);
    return () => { libraryChannel.current = null; channel.close(); };
  }, [applyLibraryChange]);

  const [kbDialog, setKbDialog] = useState<KbPanelRequest | null>(null);
  const kbOpen = !!kbDialog && kbDialog.sessionId === (currentSessionId ?? '');
  const showKnowledge = useCallback((request: KbPanelRequest) => {
    if (request.view !== 'references') return;
    const sessionId = request.sessionId ?? currentSessionId ?? '';
    if (!sessionId || sessionId !== (currentSessionId ?? '')) return;
    setKbDialog({ ...request, view: 'references', sessionId });
  }, [currentSessionId]);
  const closeKnowledge = useCallback(() => setKbDialog(null), []);
  useEffect(() => {
    const onRequest = (event: Event) => showKnowledge((event as CustomEvent<KbPanelRequest>).detail);
    window.addEventListener(KB_PANEL_EVENT, onRequest);
    return () => window.removeEventListener(KB_PANEL_EVENT, onRequest);
  }, [showKnowledge]);
  useEffect(() => {
    setKbDialog(panel => panel && panel.sessionId !== (currentSessionId ?? '') ? null : panel);
  }, [currentSessionId]);
  const kbTrace = useMemo<KbTrace | undefined>(() => {
    if (!kbOpen || !kbDialog) return;
    const pinned = kbDialog.trace;
    const messages = currentSession?.messages ?? [];
    const message = pinned ? messages.find(item => item.id === pinned.messageId)
      : [...messages].reverse().find(item => !item.note);
    if (!message?.kbRefs || message.role !== 'assistant') return pinned;
    return { messageId: message.id, citations: message.kbRefs, citedIds: citedKbIds(message) };
  }, [kbOpen, kbDialog, currentSession?.messages]);

  /**
   * useChat 与 ChatPage 目前仍按 CustomAgent 的形态取数据（systemPrompt /
   * permissionMode）。把注册表里的 Agent 映射成这个形态，避免改动这两处的
   * 内部逻辑；等自定义提示词功能整体迁移过去后可以再收掉这层适配。
   */
  const legacyAgents: CustomAgent[] = useMemo(
    () =>
      registry.agents.map(a => ({
        id: a.id,
        name: a.name,
        description: a.description,
        systemPrompt: '',
        icon: a.icon,
        // A160：上传的 Logo 也要带过去，否则「新建对话页」里选 Agent 时
        // 显示的还是内置图标，和通讯录/会话列表对不上。
        logoUrl: a.logoUrl,
        color: a.color,
        permissionMode: 'default' as PermissionMode,
        // P4-5：把注册表的能力矩阵一起带过去，场景页据此如实提示
        // 「该 Agent 无法强制只读」——否则用户会以为选了只读就真的只读。
        permissionSupport: a.permissionSupport,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    [registry.agents]
  );

  const getLegacyAgent = useCallback(
    (id: string) => legacyAgents.find(a => a.id === id),
    [legacyAgents]
  );

  /**
   * P1：服务端把「这一轮真正生效的模型」盖章回来时回显。
   *
   * `effective` 为空 = 解析结果是「不传 --model、由 Agent 自己决定」，
   * 此时**不**清成空：一个空的下拉比一个不生效的名字更难解释，提示由
   * `useChat` 给出。会话里存的那份也要一起改，否则切换会话时恢复 effect
   * 会按旧值把界面拉回去。
   */
  const handleModelResolved = useCallback(
    ({ sessionId, effective }: { sessionId: string; effective: string }) => {
      if (!effective) return;
      if (viewedSessionRef.current === sessionId) setSelectedModel(effective);
      updateSessionModel(sessionId, effective);
    },
    [setSelectedModel, updateSessionModel]
  );

  const {
    isLoading,
    /** 正在跑的会话 id（a142）：会话列表的粒子角标据此派生「正在跑」 */
    runningIds,
    inputValue,
    setInputValue,
    appendDraftToSession,
    clearInputIfUnchanged,
    discardDraft,
    hasComposerDraft,
    sendMessage,
    regenerate,
    handleStop,
    handlePause,
    canPause,
    pausing,
    resumePrompt,
    resolveResumeConfirm,
  } = useChat({
    currentSession,
    currentSessionId,
    selectedModel,
    getAgent: getLegacyAgent,
    addSession,
    updateSession,
    updateSessionMessages,
    updateSessionModel,
    setCurrentSessionId,
    setSessions,
    onModelResolved: handleModelResolved,
  });
  const composerDrafts = useRef(new Map<string, ComposerDraftExtras>());
  useOrganizerSync(currentSessionId, sessions, setSessions, session =>
    hasComposerDraft(session.id) || !!composerDrafts.current.get(session.id)?.attachments?.length ||
    (!!session.cwd && hasWorkspaceDraft(session.id, session.cwd)));
  const runningGroups = useRunningGroups();
  const activeSessionIds = useMemo(() => {
    const ids = new Set([...runningIds, ...runningGroups]);
    for (const run of activeRuns) {
      if (run.sessionId) ids.add(run.sessionId);
    }
    return [...ids];
  }, [runningIds, runningGroups, activeRuns]);
  const childHub = useChildChats(sessions,currentSessionId,activeSessionIds);
  const refreshChildren = childHub.refresh;

  const localChatKey = chatArchiveKey && !returnMemoryView && !/^(app|own|paper):/.test(chatArchiveKey)
    ? chatArchiveKey : null;
  const local = useLocalContinuation(localChatKey);
  // 当前会话绑定的 Agent
  const currentAgent = registry.getAgent(local.choice?.agentId ?? currentSession?.agentId);
  const currentAgentId = currentAgent?.id;
  const currentCatalogKey = agentCatalogKey(currentAgent);
  const [authRecovered, setAuthRecovered] = useState<Record<string, number>>({});
  const refreshAgents = registry.load;
  const handleAuthRecovered = useCallback((agentId: string) => {
    setAuthRecovered(previous => ({ ...previous, [agentId]: Date.now() }));
    void refreshAgents();
  }, [refreshAgents]);
  const lastAgentFailure = useMemo(() => {
    if (!currentAgent || !currentSession || currentSession.kind === 'group') return;
    for (let index = currentSession.messages.length - 1; index >= 0; index--) {
      const reply = currentSession.messages[index];
      if (reply.role !== 'assistant' || (reply.agentId && reply.agentId !== currentAgent.id)) continue;
      const failure = chatFailureOf(reply);
      if (!failure && reply.isStreaming) continue;
      if (failure?.kind !== 'auth') return failure?.native ? 'native' : undefined;
      const at = reply.timestamp.getTime();
      const diagnostic = currentAgent.diagnostic;
      if (authRecovered[currentAgent.id] > at ||
          (diagnostic?.class === 'ok' && diagnostic.source !== 'probe' && Date.parse(diagnostic.at) > at)) return;
      return 'auth';
    }
  }, [currentAgent, currentSession, authRecovered]);
  const authRequired = lastAgentFailure === 'auth';
  // 通讯录点开的资料页对象。名册刷新后若该 Agent 消失，这里自然变 undefined，
  // 资料页随之退回空态，不会停在一个已不存在的人身上。
  const selectedContact = detailAgentId ? contactAgents.find(agent => agent.id === detailAgentId) : undefined;
  const detailAgent = selectedContact?.familyPeers ? {
    ...selectedContact,
    familyPeers: selectedContact.familyPeers.filter(peer => contactAgents.some(agent => agent.id === peer.id)),
  } : selectedContact;
  const detailRecentSessions = useMemo(() => {
    if (!detailAgent) return [];
    return sessions
      .filter(s => !s.archivedAt && (s.kind === 'group' ? s.agentIds?.includes(detailAgent.id) : s.agentId === detailAgent.id))
      .slice()
      .sort((a, b) => new Date(b.updatedAt ?? b.createdAt).getTime() - new Date(a.updatedAt ?? a.createdAt).getTime())
      .slice(0, 3)
      .map(s => ({ id: s.id, title: s.title || s.id }));
  }, [sessions, detailAgent?.id]);

  /**
   * 当前 Agent 自己的模型列表。
   *
   * 为什么不直接用全局的 SDK 模型列表：模型名是**各 Agent 私有的命名空间**。
   * 对 hermes / opencode 展示 claude-* 既不真实（选中后调用直接失败），
   * 也让「模型」这个控件对它们失去意义。列表为空 = 前端不显示下拉。
   */
  const [agentModels, setAgentModels] = useState<Model[]>([]);
  /**
   * 该 Agent 自己的默认模型（后端随模型列表一起给出）。
   *
   * 为什么需要：模型列表按 provider 分组、免费在前，第一条**不是**默认模型
   * （opencode 的默认是 zai/glm-4.7，列表第一条是 OpenCode Zen 的免费模型）。
   * 靠下标选初始值等于把「默认」这个语义丢掉，用户会在不知情时换掉模型。
   */
  const [agentDefaultModel, setAgentDefaultModel] = useState<string>('');

  /**
   * 模型清单的来源与可切换性（A151）。
   *
   * 默认 `selectable: true`：绝大多数 Agent 走 catalog 那条路，不能因为
   * 请求还没回来就把下拉禁掉。后端明确说 `selectable: false` 时才切成只读。
   */
  const [agentModelSource, setAgentModelSource] = useState<AgentModelSource & { forAgent?: string }>({
    kind: 'unknown',
    selectable: true,
  });

  /**
   * 「本机 CLI 配置里写过的模型名」（自动发现并可选）。
   *
   * 与 agentModels 是**两条独立的线**：那份是 CLI 枚举/配置清单（受
   * source / selectable / readonly 那套闸门约束），这份只是从本机各家
   * 配置文件 + 通用环境变量里发现的名字，界面单独成一组、标「未验证」。
   * 服务端随 /api/agents/:id/models 以平级字段 `configured` 下发；
   * 前端按 agentIds 过滤成「只属于当前 Agent」的那些。
   */
  const [configuredModels, setConfiguredModels] = useState<CliConfiguredModel[]>([]);

  /**
   * 模型清单的「代号」。
   *
   * 设置页里点了「刷新模型清单」之后，后端会重新枚举，但下面那个 effect 只
   * 依赖 `currentAgentId` —— 用户刷完回到会话，菜单还是刷新前那份，等于按钮
   * 白点了。改一个计数器当依赖，就能在不换 Agent 的情况下强制重取。
   */
  const [modelsEpoch, setModelsEpoch] = useState(0);
  const forceModelRefresh = useRef(false);

  /**
   * #16：任何一处保存 / 清除 / 切换凭据后，服务端都会让模型缓存失效；
   * 这里把同一件事通知给「当前 Agent 的模型清单」那条 effect。
   * 平台清单由 `useModels` 自己订阅同一个事件重拉，两条线互不重复。
   * 事件总线已做同 tick 合并，一次保存只重取一轮。
   */
  useEffect(() => subscribeCredentialChanges(() => {
    setModelsEpoch(v => v + 1);
  }), []);

  /**
   * 上一个 Agent 的 id（A162）。
   *
   * 用来区分两种「清单要重取」：**换 Agent** 和 **同一个 Agent 重新枚举**
   * （`modelsEpoch`）。只有前者需要把模型选中值作废 —— 模型名是各 Agent
   * 私有的命名空间，opencode 的 `zai/glm-4.7` 在 gemini 那里根本不存在。
   *
   * `mounted` 是必须的：首次挂载时 `currentAgentId` 从 undefined 变成有值，
   * 那不是「换 Agent」，不能因此清掉用户上次用过的默认模型。
   */
  const agentSwitchRef = useRef<{ mounted: boolean; id?: string }>({ mounted: false });

  useEffect(() => {
    const switched =
      agentSwitchRef.current.mounted && agentSwitchRef.current.id !== currentAgentId;
    agentSwitchRef.current = { mounted: true, id: currentAgentId };

    if (!currentAgentId) {
      setAgentModels([]);
      setAgentDefaultModel('');
      setAgentModelSource({ kind: 'unknown', selectable: true });
      setConfiguredModels([]);
      return;
    }

    /* A162：换 Agent 的**那一刻**就把模型选中值清空，不等新清单回来。
       等清单就有一段窗口期：此刻手上还是上一个 Agent 的清单，一个陌生模型名
       在里面「合法」，`pickableModels` 的校验会放它过去 —— 用户这时发出
       首条消息就带着它走了（服务端按该 Agent 的默认模型处理，界面却显示
       「已选中」，正是这个项目一直在守的那种假控件）。
       清空是安全的：空值在后端就是「用这个 Agent 自己的默认模型」。 */
    if (switched) {
      setAgentModels([]);
      setAgentDefaultModel('');
      setAgentModelSource({ kind: 'unknown', selectable: true });
      setSelectedModel('');
      setConfiguredModels([]);
    }

    let cancelled = false;
    void (async () => {
      try {
        const data = await loadAgentCatalog(currentAgentId, forceModelRefresh.current);
        if (!cancelled) {
          setAgentModels(Array.isArray(data.models) ? data.models : []);
          setAgentDefaultModel(typeof data.defaultModel === 'string' ? data.defaultModel : '');
          /* A151：后端会明确说这份清单是哪来的、能不能切。
             老服务端不返回这两个字段时按「有列表就可选」处理 —— 向后兼容，
             别把升级前的响应解读成「只读」。 */
          const kind: AgentModelSource['kind'] =
            data.source === 'agent-config'
              ? 'agent-config'
              : data.source === 'manual'
                ? 'manual'
                : data.source === 'catalog'
                  ? 'catalog'
                  : 'unknown';
          setAgentModelSource({
            kind,
            selectable: data.selectable !== false,
            // P3：手动填模型名模式。后端只在这种 Agent **真的接受 --model**
            // 时才会给，前端不自己判断。
            manual: data.manual,
            note: typeof data.note === 'string' ? data.note : undefined,
            sharedProvider: data.sharedProvider && typeof data.sharedProvider.name === 'string' &&
              typeof data.sharedProvider.model === 'string' ? data.sharedProvider : undefined,
            currentModel:
              kind === 'agent-config' && typeof data.defaultModel === 'string'
                ? data.defaultModel
                : undefined,
            // P0：这份清单的来源 / 枚举时刻 / 是否校验过（老服务端没有就留空）
            provenance: asProvenance(data.provenance) ?? undefined,
            // 这份结论属于哪个 Agent —— 切 Agent 时旧结论不能沿用
            forAgent: currentAgentId,
          });
          /* 「本机 CLI 配置模型」是**平级字段**，与 data.source / selectable
             那套闸门无关：单独读、按 agentIds 过滤成只属于当前 Agent 的，
             单独成组。老服务端不下发 data.configured 时按空处理。 */
          setConfiguredModels(data.configured);
        }
      } catch {
        // 拿不到就当没有：宁可不显示下拉，也不塞一份不属于它的模型列表
        if (!cancelled) {
          setAgentModels([]);
          setAgentDefaultModel('');
          setAgentModelSource({ kind: 'unknown', selectable: false, forAgent: currentAgentId });
          setConfiguredModels([]);
        }
      }
    })();
    forceModelRefresh.current = false;
    return () => {
      cancelled = true;
    };
  }, [currentAgentId, currentCatalogKey, modelsEpoch, setSelectedModel]);

  /**
   * A156：只有 Tencent SDK（CodeBuddy / WorkBuddy）用平台模型清单。
   * claude / codex 也是 kind='sdk'，但模型名属于各自厂商的命名空间；
   * 把平台清单兜底给它们，下拉里就会出现点了必然失败的假选项。
   */
  const usesPlatformModels = useMemo(
    () => currentAgent?.kind === 'sdk' && (currentAgent.sdkProvider ?? 'tencent') === 'tencent',
    [currentAgent?.kind, currentAgent?.sdkProvider]
  );

  /** SDK 类 Agent 用平台模型列表；其余用各自上报或声明的列表 */
  const activeModels = useMemo(() => {
    if (agentModelSource.forAgent === currentAgentId && agentModels.length > 0) return agentModels;
    return usesPlatformModels ? models : [];
  }, [agentModelSource.forAgent, currentAgentId, agentModels, usesPlatformModels, models]);

  /** 与 activeModels 配套的来源信息；SDK 类退回平台清单时同样是可选的 catalog */
  const platformModelNote = modelsLoading
    ? t('chat.input.discoveringModels')
    : modelsError
      ? t('chat.input.modelsUnavailable', { error: modelsError })
      : undefined;
  const platformModelSource = useMemo<AgentModelSource>(() => ({
    kind: 'catalog',
    selectable: true,
    provenance: modelProvenance ?? undefined,
    ...(modelsLoading ? { loading: true } : {}),
    ...(platformModelNote ? { note: platformModelNote } : {}),
  }), [modelProvenance, modelsLoading, platformModelNote]);

  const activeModelSource = useMemo<AgentModelSource>(() => {
    /* 判据不能是「列表非空」：手动模式（P3）与只读清单都可能是空数组，
       按长度判会把刚拿到的结论丢掉，界面又退回「模型由 Agent 决定」。
       所以认的是「这份结论是不是当前这个 Agent 的」。 */
    if (agentModelSource.forAgent === currentAgentId) {
      /* 但 `unknown` + 空列表这条结论**不能**直接采信（A161 回归）。
         它表达的是「这个 Agent 自己不枚举模型」，不是「模型不能切」。
         WorkBuddy 改走 SDK（A155）后正好落进这一格：模型清单来自 SDK 的
         平台目录（`/api/models`，26 条 Auto/Fast/DeepSeek…），而 Agent 级
         接口只回 unknown —— 旧写法于是把一份**能选**的清单渲染成只读，
         表现为「模型不能切换了」。
         只读清单（agent-config 且 selectable:false）自带 models，走不到这里；
         手动模式 kind='manual' 也不受影响。 */
      const noOwnCatalog = agentModelSource.kind === 'unknown' && agentModels.length === 0;
      if (!noOwnCatalog) return agentModelSource;
      if (usesPlatformModels) return platformModelSource;
      return agentModelSource;
    }
    if (usesPlatformModels) return platformModelSource;
    return { kind: 'unknown', selectable: true, loading: !!currentAgentId };
  }, [agentModels, agentModelSource, currentAgentId, usesPlatformModels, platformModelSource]);

  /**
   * WorkBuddy 探测完成前平台清单只会拿到兜底的 Auto；等 Agent 真正就绪后
   * 自动重新向 SDK 取一次，用户不用先手动刷新才能看到其他模型。
   */
  const platformAutoRefreshRef = useRef<string | null>(null);
  useEffect(() => {
    if (bootPref('onDemandAgents') || !usesPlatformModels || !currentAgentId || currentAgent?.status.availability !== 'ready') {
      platformAutoRefreshRef.current = null;
      return;
    }
    const key = currentCatalogKey;
    if (platformAutoRefreshRef.current === key) return;
    platformAutoRefreshRef.current = key;
    void fetchModels(true);
  }, [usesPlatformModels, currentAgentId, currentAgent?.status.availability, currentCatalogKey, fetchModels]);

  /**
   * **能真正传下去**的模型（A151）。
   *
   * 只读清单（selectable:false）不能参与「自动选一个」——否则会挑中一条
   * 写进会话，发出去时被 CLI 忽略，界面上却显示已选中。那正是这个项目
   * 一直在守的假控件。
   */
  const pickableModels = useMemo(
    () => (activeModelSource.selectable ? activeModels.filter(model => model.enabled !== false) : []),
    [activeModelSource.selectable, activeModels]
  );

  const setQoderModelEnabled = useCallback(async (modelId: string, enabled: boolean) => {
    const res = await api.patch('/api/preferences', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ qoderModelOverrides: { [modelId]: enabled } }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (agentSwitchRef.current.id === 'qoder') {
      setAgentModels(models => models.map(model => model.modelId === modelId ? { ...model, enabled } : model));
      setModelsEpoch(epoch => epoch + 1);
    }
  }, []);

  /**
   * 手动填模型名模式（P3）。
   *
   * 这一类 Agent 的 `models` 恒为空（没有枚举命令），但用户填的名字
   * **真的能传下去**。所以不能走下面那条「列表为空就清空选中」的规则 ——
   * 那会在每次渲染时把用户刚填的模型名抹掉。
   */
  const manualModel = !!activeModelSource.manual;

  /**
   * 标定一个「未验证」模型（A151 / P2）。
   *
   * 触发点只有一个：用户**在菜单里点了那一条**。不挂在打开菜单、启动应用
   * 这类自动路径上 —— 一次标定要真起一次 CLI（qoder 冷态实测 8-20s）、
   * 真花 token，十几条一起跑就是十几分钟的黑屏。
   *
   * 返回值决定浮层的下一步：`ok` 才写进会话，否则把 CLI 的**原话**贴出来。
   * 改写过的「不可用」用户没法判断是自己账号的问题还是模型名的问题。
   *
   * 成功时 `modelsEpoch++` 让清单重取一次：那条的 `verified` 会变成 true，
   * 「未验证」角标随之消失。只改本地 state 不够 —— 刷新一次又回来了。
   */
  const handleProbeModel = useCallback(async (modelId: string) => {
    const result = await probeAgentModel(currentAgentId || '', modelId);
    if (result.ok) setModelsEpoch(e => e + 1);
    return result;
  }, [currentAgentId]);

  const usesSharedCatalog = agentModelSource.forAgent === currentAgentId && agentModelSource.sharedProvider?.automatic === false;
  const sessionChoice = currentSessionId ? sessionModels[currentSessionId] ?? currentSession?.model : undefined;
  // 切到某个 Agent 后，若当前选中的模型不属于它，改用**它自己的默认模型**
  // （后端随列表给出），拿不到默认值时才退到第一条。
  // 否则界面上会显示一个该 Agent 根本不认识的模型名。
  // 该 Agent 没有模型列表时（自管模型）清空选中：既避免显示一个陌生模型名，
  // 也不该为了这个空值去 PATCH 一次会话。
  useEffect(() => {
    // 手动模式（P3）：模型名是用户自己填的，这里没有「列表」可比对，
    // 一旦按列表清空就等于把用户填的值抹掉。
    if (manualModel) return;
    /* A162：清单还没跟上当前 Agent（刚切过去、请求在途）。
       此刻这份清单属于上一个 Agent，拿它校验只会把值改错；更糟的是
       `pickableModels` 为空时下面会走「清空选中」—— 那正是 A151 踩过的
       坑，这次从「切 Agent」这个入口复发。等清单回来再判。 */
    if (agentModelSource.forAgent !== currentAgentId) return;
    if (usesSharedCatalog) {
      const wanted = (currentSessionId ? sessionChoice : selectedModel) || agentDefaultModel;
      const next = pickableModels.some(m => m.modelId === wanted) ? wanted : '';
      if (selectedModel !== next) setSelectedModel(next);
      return;
    }
    if (configuredModels.some(m => m.id === selectedModel)) return;
    // 基础模型列表不一定包含自建接入点。不能用服务方返回的第一项覆盖
    // 已选模型或在用户尚未选择时代选一个可能收费的模型。
    if (currentAgentId === 'doubao' || currentAgentId === 'kimicode') {
      if (!selectedModel && agentDefaultModel && pickableModels.some(m => m.modelId === agentDefaultModel)) {
        setSelectedModel(agentDefaultModel);
      }
      return;
    }
    if (pickableModels.length === 0) {
      if (selectedModel) setSelectedModel('');
      return;
    }
    if (pickableModels.some(m => m.modelId === selectedModel)) return;
    /* A213：configured（本机 CLI 配置 / WorkBuddy 桌面端自定义模型）是平级
       可选组，不在平台目录里 —— 不放行的话，点选后下一帧就被本 effect
       按上面的规则弹回内置默认，表现为「菜单里点不动」（2026-11-13 真机
       实测：WorkBuddy 自定义模型两条全中）。与 model-routing 的
       configuredLookup 放行（A210）必须同源：弹窗层放行、归一化层不放行
       等于假控件。 */
    const preferred = pickableModels.some(m => m.modelId === agentDefaultModel)
      ? agentDefaultModel
      : pickableModels[0].modelId;
    setSelectedModel(preferred);
  }, [
    pickableModels,
    selectedModel,
    setSelectedModel,
    agentDefaultModel,
    usesSharedCatalog,
    currentSessionId,
    sessionChoice,
    manualModel,
    agentModelSource.forAgent,
    currentAgentId,
    configuredModels,
  ]);

  // 从 URL 同步 sessionId
  useEffect(() => {
    if (urlSessionId && urlSessionId !== currentSessionId) {
      setCurrentSessionId(urlSessionId);
    } else if (!urlSessionId && !isSettingsPage && currentSessionId) {
      setCurrentSessionId(null);
    }
  }, [urlSessionId, isSettingsPage, currentSessionId, setCurrentSessionId]);

  useEffect(() => {
    if (urlSessionId && urlSessionId === deletedInOtherWindow) navigate('/', { replace: true });
  }, [deletedInOtherWindow, navigate, urlSessionId]);

  /**
   * A164：URL → 扩展视图状态的同步（双向深链）。
   *
   * 清空分支同样必须存在：从 `/extensions/skill/A` 退到 `/extensions` 时
   * 若不清，右侧会继续挂着 A 的详情 —— URL 说没选、界面说选了。
   *
   * kind 白名单校验不可省：`/extensions/bogus/x` 这种手输链接如果原样
   * 塞进 state，详情接口会回 400，用户看到的是一句「kind 只能是 skill 或 mcp」
   * 的技术错误，而不是「这条不存在，已退回列表」。
   */
  useEffect(() => {
    if (!isExtensionsPath) return;
    const validKind = urlExtKind === 'skill' || urlExtKind === 'mcp';
    if (validKind && urlExtName) {
      setSelectedExt(prev =>
        prev && prev.kind === urlExtKind && prev.name === urlExtName
          ? prev
          : { kind: urlExtKind as ExtensionKind, name: urlExtName }
      );
    } else if (selectedExt) {
      setSelectedExt(null);
    }
  }, [isExtensionsPath, urlExtKind, urlExtName, selectedExt]);

  /**
   * A164：深链里的扩展已经不存在（被移除 / 手输了一个不存在的名字）时，
   * 把 URL 收回 `/extensions`。
   *
   * 判据是 `ext.loaded` 而不是 `items.length`：一个扩展都没导入的干净环境里
   * 列表合法地是空数组，拿长度判会把「还没拉过」误当成「不存在」
   * （A151 踩过两次）。`loaded` 只在**成功**拉过一轮后才为 true，
   * 请求失败时保持 false，于是网络抖动不会把人踢回列表。
   */
  useEffect(() => {
    if (!isExtensionsPath || !selectedExt) return;
    if (!ext.loaded) return;
    if (ext.items.some(it => it.kind === selectedExt.kind && it.name === selectedExt.name)) return;
    setSelectedExt(null);
    navigate('/extensions', { replace: true });
  }, [isExtensionsPath, selectedExt, ext.loaded, ext.items, navigate]);

  /**
   * A164：进扩展栏才拉列表。
   *
   * 与项目栏同一条理由 —— 启动时白拉一次纯浪费。但这里**每次进栏都拉**：
   * 用户可能刚在自己的客户端里装了个新技能，只拉一次的话切回来看到的
   * 是一份没有线索说明它过期的旧快照。
   */
  useEffect(() => {
    if (nav !== 'extensions') return;
    void reloadExtList();
  }, [nav, reloadExtList]);

  // 当切换会话时，恢复该会话的模型选择。
  // 会话里**没有记模型**（新会话 / 老数据）时不要写空值 —— 那会把上面
  // 按 Agent 默认模型选好的值清掉，界面变成一个空的模型下拉。
  // 该 Agent 真的没有模型列表时，由上面的 effect 负责清空。
  useEffect(() => {
    if (usesSharedCatalog) return;
    if (currentSessionId && sessionModels[currentSessionId]) {
      setSelectedModel(sessionModels[currentSessionId]);
    } else if (currentSession?.model) {
      setSelectedModel(currentSession.model);
    }
  }, [currentSessionId, sessionModels, currentSession, setSelectedModel, usesSharedCatalog]);

  useEffect(() => {
    fetchSessions();
  }, [fetchSessions]);

  const updateAssistantBinding = useCallback(async (session: Session, agentId: string, model: string) => {
    if (switchingSessionRef.current || activeSessionIds.includes(session.id)) return;
    switchingSessionRef.current = session.id;
    setAgentSwitchSession(session.id);
    try {
      const response = await api.put('/api/assistant/session/model', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId:session.id, agentId, model, expectedAgentId: session.agentId ?? null, expectedModel: session.model ?? '' }),
      });
      if (!response.ok) {
        if (response.status === 409) void loadSessionMessages(session.id, true);
        throw new Error(t('chat.input.assistantBindingFailed'));
      }
      const result = await response.json().catch(() => null);
      if (result?.switchEvent) addSessionSwitch(session.id, result.switchEvent);
      updateSession(session.id, { agentId, model, reasoningEffort: '', dangling: null,
        ...(result?.permissionMode ? {permissionMode:result.permissionMode} : {}) });
      updateSessionModel(session.id, model);
      if (viewedSessionRef.current === session.id) setSelectedModel(model);
    } catch {
      MessagePlugin.error(t('chat.input.assistantBindingFailed'));
    } finally {
      switchingSessionRef.current = undefined;
      setAgentSwitchSession(undefined);
    }
  }, [activeSessionIds, addSessionSwitch, loadSessionMessages, setSelectedModel, updateSession, updateSessionModel]);

  const updateCurrentSessionModel = useCallback(
    (modelId: string) => {
      if (switchingSessionRef.current === currentSessionId) return;
      if (modelSwitchingRef.current === currentSessionId) return;
      if (modelId === selectedModel) return;
      if (currentSession && isAssistantChat(currentSession.id) && currentSession.agentId) {
        void updateAssistantBinding(currentSession, currentSession.agentId, modelId);
        return;
      }
      const previousSelected = selectedModel;
      const previousSessionModel = currentSession?.model ?? '';
      setSelectedModel(modelId);
      // A135：用户亲手选过的模型成为下次启动的默认（原来只落在 localStorage，
      // 打包态换端口就没了）。会话级那份仍由 updateSessionModel 管，两者不冲突。
      if (!usesSharedCatalog) pushPrefs({ defaultModel: modelId });
      if (!currentSessionId) return;
      updateSessionModel(currentSessionId, modelId);
      const session = currentSession;
      if (!session || session.isLocal || session.kind === 'group') return;
      modelSwitchingRef.current = session.id;
      setModelSwitchSession(session.id);
      void (async () => {
        try {
          const response = await api.put(`/api/sessions/${encodeURIComponent(session.id)}/model`, {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: modelId, expectedAgentId: session.agentId ?? null }),
          });
          if (!response.ok) {
            if (response.status === 409) void loadSessionMessages(session.id, true);
            throw new Error(t('chat.input.modelChangeFailed'));
          }
          const result = await response.json().catch(() => null);
          if (result?.switchEvent) addSessionSwitch(session.id, result.switchEvent);
        } catch {
          updateSessionModel(session.id, previousSessionModel);
          if (viewedSessionRef.current === session.id) {
            setSelectedModel(previous => (previous === modelId ? previousSelected : previous));
            if (!usesSharedCatalog) pushPrefs({ defaultModel: previousSelected || null });
          }
          MessagePlugin.error(t('chat.input.modelChangeFailed'));
        } finally {
          if (modelSwitchingRef.current === session.id) {
            modelSwitchingRef.current = undefined;
            setModelSwitchSession(previous => (previous === session.id ? undefined : previous));
          }
        }
      })();
    },
    [currentSessionId, currentSession, selectedModel, updateAssistantBinding, updateSessionModel, addSessionSwitch, loadSessionMessages, setSelectedModel, usesSharedCatalog]
  );

  /**
   * 新建会话时该带哪个模型名（A162）。
   *
   * 只有当目标 Agent **就是**当前 Agent 时才敢沿用界面上的选中值。换了一个
   * Agent 就必须留空 —— 模型名是各 Agent 私有的命名空间，把一个不属于它的
   * 名字写进会话，等于给这条会话埋一个「界面显示已选中、发出去却被忽略」的
   * 假值；而它会随会话落库，下次打开还挂着。空值由后端解释为
   * 「用该 Agent 自己的默认模型」，等清单回来再由 effect 填上具体名字。
   */
  const modelForNewSession = useCallback(
    (agentId?: string) => {
      if (agentId) {
        const saved = getAgentDefaultModels()[agentId];
        if (usesSharedCatalog && agentId === currentAgentId) {
          return saved && pickableModels.some(m => m.modelId === saved) ? saved : agentDefaultModel;
        }
        if (saved) return saved;
      }
      return agentId && agentId === currentAgentId ? selectedModel : '';
    },
    [currentAgentId, selectedModel, usesSharedCatalog, agentDefaultModel, pickableModels]
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string, nativeTarget?: string) => {
      try {
        const { navigateTo, deletedLibraryKeys } = await deleteSession(sessionId, nativeTarget);
        for (const key of deletedLibraryKeys) {
          const change = { key, conversation: null };
          applyLibraryChange(change);
          libraryChannel.current?.postMessage(change);
        }
        discardDraft(sessionId);
        for (const attachment of composerDrafts.current.get(sessionId)?.attachments ?? []) {
          if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
        }
        composerDrafts.current.delete(sessionId);
        if (projects.length > 0) void fetchProjects();
        if (navigateTo) navigate(navigateTo, { replace: true });
        MessagePlugin.success(t(nativeTarget ? 'chat.actions.deletedWithNative' : 'chat.actions.deleted'));
        return true;
      } catch (error) {
        MessagePlugin.error(error instanceof Error ? error.message : t('chat.actions.deleteFailed'));
        return false;
      }
    },
    [deleteSession, discardDraft, navigate, fetchProjects, projects.length, applyLibraryChange, t]
  );

  const updateConversation = useCallback(async (...args: Parameters<typeof saveConversation>) => {
    try {
      await saveConversation(...args);
      if (args[2] !== undefined || args[1].pinned !== undefined || args[1].title !== undefined) void refreshChildren();
      return true;
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : t('chat.actions.saveFailed'));
      return false;
    }
  }, [saveConversation, refreshChildren]);

  const handlePinConversation = useCallback((id: string, pinned: boolean) => updateConversation(id, { pinned }), [updateConversation]);

  const handleArchiveSession = useCallback(async (id: string, archived: boolean) => {
    if (!await updateConversation(id, {}, archived)) return;
    if (projects.length) void fetchProjects();
    MessagePlugin.success(archived ? t('chat.actions.archived') : t('chat.actions.unarchived'));
  }, [updateConversation, fetchProjects, projects.length]);

  const handleCopyConversation = useCallback(async (id: string, local = false) => {
    try {
      const read = local ? readLibraryConversationMarkdown : readSessionMarkdown;
      const { markdown } = await read(id, agentId => registry.getAgent(agentId)?.name ?? agentId);
      if (!await copyText(markdown)) throw new Error('无法访问剪贴板');
      MessagePlugin.success(t('chat.actions.copiedMarkdown'));
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : t('chat.actions.copyConversationFailed'));
    }
  }, [registry]);

  const handleOpenConversationWindow = useCallback(async (id: string, local = false) => {
    const target = sessions.find(session => session.id === id);
    if (!target && !local) return;
    const desktop = (window as Window & { clab?: { openConversationWindow?: (id: string, local?: boolean) => Promise<boolean> } }).clab;
    try {
      if (target?.isLocal && !await updateConversation(id, { title: target.title })) return;
      if (desktop?.openConversationWindow) {
        if (!await desktop.openConversationWindow(id, local)) throw new Error(t('chat.actions.openWindowFailed'));
      } else {
        const path = local ? `/?${new URLSearchParams({ conversation: id })}` : `/chat/${encodeURIComponent(id)}`;
        window.open(path, '_blank', 'noopener,noreferrer,popup');
      }
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : t('chat.actions.openWindowFailed'));
    }
  }, [sessions, updateConversation]);

  /**
   * 导出会话为 Markdown（P6）。
   *
   * 成败都要给反馈：下载动作发生在浏览器里，用户看不到文件系统，
   * 静默成功和静默失败都让人以为「点了没反应」。Agent 名用注册表
   * 现译，群聊导出时每个气泡才有作者名（而不是一串 id）。
   */
  const handleExportSession = useCallback(
    async (sessionId: string, local = false) => {
      try {
        const resolveAgent = (id: string) => registry.getAgent(id)?.name ?? id;
        const { fileName } = local
          ? downloadSessionMarkdown(await readLibraryConversationMarkdown(sessionId, resolveAgent))
          : await exportSessionToMarkdown(sessionId, resolveAgent);
        MessagePlugin.success(t('chat.actions.exported', { name: fileName }));
      } catch (err) {
        MessagePlugin.error(t('chat.actions.exportFailed', { error: err instanceof Error ? err.message : String(err) }));
      }
    },
    [registry]
  );

  const handleSelectSession = useCallback(
    (sessionId: string, decisionId?: string, chapterId?: string, messageId?: string) => {
      setCurrentSessionId(sessionId);
      const params = new URLSearchParams(returnProjectId ? viewLocation.search : '');
      params.delete('conversation');
      params.delete('task');
      const anchor = messageId ? `#msg-${encodeURIComponent(messageId)}` :
        chapterId ? `#book-decision-${encodeURIComponent(chapterId)}` :
        decisionId ? `#research-decision-${encodeURIComponent(decisionId)}` : '';
      const target = `/chat/${encodeURIComponent(sessionId)}${params.size ? `?${params}` : ''}${anchor}`;
      if (target !== `${location.pathname}${location.search}${location.hash}`) navigate(target);
    },
    [navigate, setCurrentSessionId, returnProjectId, viewLocation.search, location]
  );

  // The library remains read-only until Send. Wait for the normal session loader
  // so the first streamed answer cannot overwrite (or be overwritten by) its history.
  const [firstLocalTurn, setFirstLocalTurn] = useState<{ session: Session; message: string }>();
  const dispatchedLocalTurn = useRef<string>();
  const openLocalChat = useCallback((id: string, first?: { session: Session; message: string }) => {
    if (first) {
      setSessions(previous => [first.session, ...previous.filter(s => s.id !== id)]);
      setFirstLocalTurn(first);
    } else if (!sessions.some(s => s.id === id)) {
      void fetchSessions();
    }
    setCurrentSessionId(id);
    // Replace the preview so Back cannot immediately redirect to this same chat.
    navigate('/chat/' + encodeURIComponent(id), { replace: true });
  }, [sessions, setSessions, fetchSessions, setCurrentSessionId, navigate]);

  const linkedChat = local.choice?.plan.sessionId;
  useEffect(() => {
    if (linkedChat) openLocalChat(linkedChat);
  }, [linkedChat, openLocalChat]);

  useEffect(() => {
    if (!firstLocalTurn) return;
    const { session, message } = firstLocalTurn;
    if (currentSessionId !== session.id || currentSession?.agentId !== session.agentId ||
        messageLoadFailures.has(session.id) || inputValue !== message) {
      setFirstLocalTurn(undefined);
      return;
    }
    if (!isMessagesLoaded(session.id) || dispatchedLocalTurn.current === session.id) return;
    dispatchedLocalTurn.current = session.id;
    setFirstLocalTurn(undefined);
    if (selectedModel === session.model && !activeSessionIds.includes(session.id)) {
      void sendMessage(message);
    } else {
      MessagePlugin.info(getLocale() === 'en' ? 'Review the draft before sending.' : '会话状态已变化，请核对草稿后发送。');
    }
  }, [firstLocalTurn, currentSessionId, currentSession, selectedModel, activeSessionIds, inputValue,
    isMessagesLoaded, messageLoadFailures, sendMessage]);

  const openTaskWorkspace = useCallback(async (projectId: string, sessionId: string, taskId: string) => {
    setCurrentSessionId(sessionId);
    const params = new URLSearchParams({ fromProject: projectId, task: taskId });
    navigate(`/chat/${encodeURIComponent(sessionId)}?${params}`);
    await fetchSessions();
  }, [fetchSessions, navigate, setCurrentSessionId]);

  const openForwardLink = useCallback((id: string, messageId: string) => {
    handleSelectSession(id, undefined, undefined, messageId);
  }, [handleSelectSession]);
  const forwardLinks = currentSession && !currentSession.isLocal && <ConversationForwardLinks key={currentSession.id}
    sessionId={currentSession.id} refreshMessages={loadSessionMessages} openSession={openForwardLink}
    agentName={id => registry.getAgent(id)?.name} />;

  async function forwardConversation(recipient: ForwardRecipient, prompt: string, model?: string) {
    if (!forwardSource) return;
    const res = await api.post(`/api/sessions/${encodeURIComponent(forwardSource.id)}/forwards`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: forwardSource.messageId, recipient, prompt, model }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(String(result.error || t('handoff.failed')));
    if (result.created) {
      addSession({ id: result.targetId, title: result.title, agentId: recipient.id,
        cwd: result.cwd ?? undefined, projectId: result.projectId ?? undefined,
        kind: 'direct', model: result.model || '', createdAt: new Date(), messages: [] });
    }
    openForwardLink(result.targetId, result.messageId);
    void loadSessionMessages(result.targetId, true);
  }

  const assistantRunningLocally = !!currentSessionId && runningIds.includes(currentSessionId);
  useEffect(() => {
    if (!currentSessionId || !isAssistantChat(currentSessionId) || assistantRunningLocally) return;
    const controller = new AbortController();
    let revision: string | undefined;
    const refresh = async () => {
      if (document.hidden) return;
      try {
        const response = await api.get('/api/assistant/session/status?sessionId=' + encodeURIComponent(currentSessionId), { signal: controller.signal });
        if (!response.ok) return;
        const info = await response.json();
        if (controller.signal.aborted || revision === info.revision) return;
        revision = info.revision;
        await loadSessionMessages(currentSessionId, true);
      } catch { /* The next check can reconnect. */ }
    };
    const timer = window.setInterval(refresh, 3000);
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [currentSessionId, assistantRunningLocally, loadSessionMessages]);

  const handleSelectChatArchive = useCallback((key: string) => {
    if (key === chatArchiveKey) return;
    setCurrentSessionId(null);
    const params = new URLSearchParams(viewLocation.pathname === '/' || urlSessionId ? viewLocation.search : '');
    params.set('conversation', key);
    if (viewLocation.pathname === '/memory') params.set('fromMemory', memorySelected ?? DEFAULT_MEMORY_VIEW);
    navigate(`/?${params}`);
  }, [chatArchiveKey, memorySelected, navigate, setCurrentSessionId, viewLocation.pathname, viewLocation.search, urlSessionId]);

  const closeChatArchive = useCallback(() => {
    if (returnMemoryView) {
      navigate(`/memory?${new URLSearchParams({ view: returnMemoryView })}`, { replace: true });
      return;
    }
    const params = new URLSearchParams(viewLocation.search);
    params.delete('conversation');
    navigate(params.size ? `/?${params}` : '/', { replace: true });
  }, [navigate, returnMemoryView, viewLocation.search]);

  useEffect(() => {
    const change = libraryChange.change;
    if (change && !change.conversation && change.key === chatArchiveKey) closeChatArchive();
  }, [libraryChange, chatArchiveKey, closeChatArchive]);

  const changeLibraryConversation = useCallback(async (key: string, patch?: LocalConversationPatch, nativeTarget?: string) => {
    try {
      const path = `/api/library/conversations/${encodeURIComponent(key)}`;
      const response = patch
        ? await api.patch(path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
        : nativeTarget ? await api.delete(path + '/native', { headers: { 'x-clab-native-session': nativeTarget } }) : await api.delete(path);
      const data = await response.json().catch(() => ({}));
      if (!response.ok && (patch || nativeTarget || response.status !== 404)) throw new Error(data.error || t('chat.actions.localFailed'));
      for (const id of data.removedDrafts ?? []) discardDraftItems(id);
      for (const alias of data.deletedLibraryKeys ?? []) {
        if (alias === key) continue;
        const notice = { key: alias, conversation: null };
        applyLibraryChange(notice);
        libraryChannel.current?.postMessage(notice);
      }
      const change = { key, conversation: patch ? data.conversation as LocalConversation : null };
      applyLibraryChange(change);
      libraryChannel.current?.postMessage(change);
      if (!patch) {
        if (projects.length) void fetchProjects();
        MessagePlugin.success(t(nativeTarget ? 'chat.actions.deletedWithNative' : 'chat.actions.deletedLocal'));
      } else if (patch.archived !== undefined) {
        MessagePlugin.success(patch.archived ? t('chat.actions.archived') : t('chat.actions.unarchived'));
      }
      return true;
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : t('chat.actions.localFailed'));
      return false;
    }
  }, [applyLibraryChange, projects.length, fetchProjects, t]);

  /**
   * A132：把「会话 id → 标题」注册给权限 store，供系统通知用。
   *
   * store 在 App 之外（不依赖 React），拿不到会话列表；反过来由 App 注册进去，
   * 通知标题才写得出「研发小组 等待授权」而不是一串 UUID。
   */
  useEffect(() => {
    setSessionTitleResolver(id => sessions.find(s => s.id === id)?.title || '未知会话');
    return () => setSessionTitleResolver(null);
  }, [sessions]);

  /**
   * A132：点系统通知 → 跳到那条会话。
   *
   * 只做「定位」，**不做任何答复** —— 通知里没有批准按钮，这条桥也不提供
   * 「批准」通道（`preload.cjs` 里刻意没有 permission-response）。
   * 浏览器开发态没有 `window.clab`，可选链直接跳过。
   */
  useEffect(() => {
    const bridge = (window as unknown as {
      clab?: { onPermissionFocus?: (cb: (sessionId: string) => void) => () => void };
    }).clab;
    const off = bridge?.onPermissionFocus?.(id => {
      if (id.startsWith('native-monitor:')) void openNativeActivity(id.slice('native-monitor:'.length), handleSelectChatArchive);
      else handleSelectSession(id);
    });
    return () => off?.();
  }, [handleSelectSession, handleSelectChatArchive]);

  useEffect(() => {
    const bridge = (window as Window & { clab?: { onAttentionFocus?: (callback: () => void) => () => void } }).clab;
    return bridge?.onAttentionFocus?.(() => {
      setCurrentSessionId(null);
      navigate('/attention');
    });
  }, [navigate, setCurrentSessionId]);

  /**
   * M01：harness 进程壳状态 → 界面明说。
   *
   * 「核心服务重启了一次，正在恢复」这条文案是 M01 验收的硬要求：杀掉
   * harness 必须看得见，而不是界面静悄悄地自己恢复。restarting 在重启
   * 期间可能出现多次（退避 3 次），用 key 去重弹一次即可 —— 恢复后的
   * 真实状态由页面刷新/数据重拉兜底。浏览器开发态没有 window.clab，
   * 可选链直接跳过。
   */
  useEffect(() => {
    const bridge = (window as unknown as {
      clab?: {
        onHarnessEvent?: (cb: (ev: { type: string; port?: number }) => void) => () => void;
      };
    }).clab;
    if (!bridge?.onHarnessEvent) return;
    const off = bridge.onHarnessEvent(ev => {
      if (ev.type === 'restarting') {
        MessagePlugin.info('核心服务重启了一次，正在恢复…');
      } else if (ev.type === 'recovered') {
        MessagePlugin.success('核心服务已恢复');
      }
      // gave-up 由主进程弹原生对话框，渲染端不重复打扰
    });
    return () => off?.();
  }, []);

  /**
   * A164：选中一条扩展（state → URL）。
   *
   * name 要 encodeURIComponent —— 技能名里
   * 有点号、斜杠的不少（`ui-ux-pro-max`、`superpowers/brainstorming`），
   * 不编码会把路径切错，落到 `/extensions/skill/superpowers` 上。
   */
  const handleSelectExtension = useCallback(
    (kind: ExtensionKind, name: string) => {
      const target = `/extensions/${kind}/${encodeURIComponent(name)}`;
      setSelectedExt({ kind, name });
      if (target !== location.pathname) navigate(target);
    },
    [navigate, location.pathname]
  );

  const handleHandoffToAssistant = useCallback(
    (prompt: string) => {
      setScheduleTarget(null);
      queueAssistantHandoff(prompt);
      handleSelectSession(ASSISTANT_SESSION_ID);
    },
    [handleSelectSession]
  );

  /**
   * A164：移除一条扩展的 **OPC 副本**（源文件不动）。
   *
   * 删完必须把选中项一起清掉并导航回列表：不清的话 URL 还指着一条
   * 已经不存在的扩展，那个「深链失效」的 effect 也会在下一帧补一刀 ——
   * 两处同时 navigate 会让后退历史里多出一条空记录。
   */
  const handleDeleteExtension = useCallback(
    async (kind: string, name: string) => {
      const ok = await removeExtension(kind, name);
      if (ok) {
        setSelectedExt(null);
        navigate('/extensions', { replace: true });
      }
      return ok;
    },
    [removeExtension, navigate]
  );

  /**
   * A164：窄屏单栏模式下的「返回列表」。
   *
   * 与项目详情不同，扩展列表**不记住选中项**在返回后回填 —— 返回的语义是
   * 「我要挑另一条」，把刚才那条继续标着高亮会让人以为它还是当前页。
   */
  const handleBackToExtensions = useCallback(() => {
    setSelectedExt(null);
    navigate('/extensions');
  }, [navigate]);

  /**
   * A164：从本机所有 Agent 目录导入一次。
   *
   * 报告必须弹给用户看 —— 「导入」这个动作在用户脑子里是「装东西」，
   * 而它实际做的是「读一遍已有目录」。不说清「新增 0 / 未变 25」，
   * 他会以为导入失败了，然后反复点。
   */
  const handleImportExtensions = useCallback(async () => {
    const report = await runExtImport();
    if (!report) return;
    const parts = [
      `新增 ${report.added}`,
      `更新 ${report.updated}`,
      `未变 ${report.unchanged}`,
    ];
    if (report.conflicts.length > 0) parts.push(`${report.conflicts.length} 条冲突`);
    if (report.blocked.length > 0) parts.push(`${report.blocked.length} 条含敏感内容`);
    MessagePlugin.success(`导入完成：${parts.join('，')}`);
  }, [runExtImport]);

  /**
   * A33 分支：把「截至这条消息」的会话复制成一个新会话并跳过去。
   *
   * 复制发生在**后端**（会话元数据 + 全部消息逐条重落），前端只拿新 id 走
   * 「刷新列表 → 选中 → 导航」三步。为什么不本地复制：消息里可能带图片
   * 块、成本统计、blocks JSON，本地拼一份迟早与库里的口径不一致，
   * 而刷新后真正被读出来的是库里那份。
   */
  const forkConversation = useCallback(
    async (sessionId: string, messageId?: string) => {
      try {
        const res = await api.post(`/api/sessions/${sessionId}/branch`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messageId }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
        // 新会话不在本地列表里，必须先拉一次列表 —— 否则刷新后它会消失
        await fetchSessions();
        handleSelectSession(j.sessionId);
        MessagePlugin.success(`已分支出新会话（${j.messageCount} 条历史）`);
      } catch (err) {
        MessagePlugin.error(
          `分支失败：${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [fetchSessions, handleSelectSession]
  );
  const handleBranch = useCallback((message: Message) => {
    if (currentSessionId) void forkConversation(currentSessionId, message.id);
  }, [currentSessionId, forkConversation]);

  /**
   * 会话栏「+」菜单里的「重新探测」。
   *
   * 这个应用里没有「加好友」——联系人就是本机已装、能被探测到的 Agent。
   * 所以「重新探测」的正确落点是**通讯录 + 重新探测**：新装一个 Agent
   * 之后，用户点这里就能让它出现在名单里，而不是给一个填 ID 的空表单。
   */
  const handleAddContacts = useCallback(() => {
    setCurrentSessionId(null);
    navigate('/contacts');
    registry.probe();
  }, [navigate, registry.probe, setCurrentSessionId]);

  /**
   * 从通讯录发起一对一对话：先建一个空的本地会话，首条消息发出时后端落库。
   *
   * A119：这个空壳会话**就是「新建对话页」的载体** —— 内容区只在
   * `currentSession` 存在时才渲染 ChatPage，而 ChatPage 在「会话为空」时
   * 整页渲染 NewChatView。所以「先建空壳」不是冗余动作，是进入新建页的
   * 唯一路径（项目详情里的「新建会话」同理）。
   *
   * 由此带来一个必须一起修的约束：空壳会话绑的 Agent 才是**事实**，
   * 新建页里那张 Agent 卡片的高亮/预览必须跟着它走，不能各说各话。
   * 见 ChatPage 的 `draftAgentId` 与 `onRebindAgent`。
   */
  const handleStartChatWith = useCallback(
    (agentId: string, fresh = false, connectedAgent?: RegisteredAgent) => {
      const existing = fresh ? undefined : sessions.find(s => s.agentId === agentId && !s.archivedAt);
      if (existing) {
        handleSelectSession(existing.id);
        return;
      }

      const agent = connectedAgent ?? registry.getAgent(agentId);
      const newSession: Session = {
        id: uuidv4(),
        title: agent?.name || '新对话',
        // A162：从别的 Agent 那边过来时不许继承它的模型名
        model: modelForNewSession(agentId),
        agentId,
        permissionMode: 'default',
        createdAt: new Date(),
        messages: [],
        // 尚未落库：首条消息发出时后端才会按这个 id 建记录
        isLocal: true,
      };

      setHiddenWorkspaceForDraft(newSession.id);
      setSessions(prev => [newSession, ...prev]);
      setCurrentSessionId(newSession.id);
      navigate(`/chat/${newSession.id}`);
    },
    [sessions, registry, modelForNewSession, setSessions, setCurrentSessionId, navigate, handleSelectSession]
  );

  const handleStartConnectedAgent = (agent: RegisteredAgent) => {
    registry.rememberAgent(agent);
    handleStartChatWith(agent.id, true, agent);
  };

  const handleStartFreshChat = useCallback(
    (agentId: string) => handleStartChatWith(agentId, true),
    [handleStartChatWith],
  );

  const firstTask = useMemo(() => isFirstTask(sessions), [sessions]);
  const firstAgent = useMemo(() => firstTask ? firstTaskAgent(registry.agents) : undefined, [firstTask, registry.agents]);
  const draftAgents = registry.agents.filter(agent => agentEntryAction(agent) === 'chat');
  const newChatAgent = useNewChatAgent();
  const defaultDraftAgent = draftAgents.find(agent => agent.id === newChatAgent)?.id ?? firstAgent?.id ?? draftAgents.find(agent => agent.diagnostic?.source === 'runtime' &&
    agent.diagnostic.class === 'ok')?.id ?? draftAgents.find(agent => agent.status.availability === 'ready')?.id ?? draftAgents[0]?.id;

  const handleNewTask = () => handleStartChatWith(defaultDraftAgent ?? '', true);
  // Keep the setup round-trip scoped to the original detail view and draft.
  // Returning to Contacts through any other path must not redirect the user.
  const setupDraft = detailSetup && detailAgentId && location.state?.draftId
    ? sessions.find(s => s.id === location.state.draftId && !s.archivedAt &&
      s.agentId === detailAgentId && !s.messages.length && !s.messageCount) : undefined;
  const returnToDraft = useCallback(() => {
    if (!setupDraft) return;
    setCurrentSessionId(setupDraft.id);
    navigate(`/chat/${encodeURIComponent(setupDraft.id)}`, { replace: true });
  }, [setupDraft, setCurrentSessionId, navigate]);
  useEffect(() => {
    if (setupDraft && detailAgent && readyForFirstTask(detailAgent)) returnToDraft();
  }, [setupDraft, detailAgent, returnToDraft]);

  const suggested = location.pathname === '/' && !location.search &&
    !sessions.some(s => s.isLocal) ? firstAgent : undefined;
  const firstAction: FirstTaskAction | undefined = suggested ? {
    label: firstTaskSetup(suggested)?.label ?? t('chat.first.start', { name: contactName(suggested) }),
    run: () => {
      const setup = firstTaskSetup(suggested);
      if (setup) openAgentDetail(suggested.id, setup.section);
      else handleStartFreshChat(suggested.id);
    },
  } : undefined;
  const setupAgent = firstTask && currentSession && currentSession.kind !== 'group' &&
    currentAgent && currentAgent.kind !== 'http' && registry.agents.includes(currentAgent) ? currentAgent : undefined;
  const setupAction = setupAgent && firstTaskSetup(setupAgent);
  const draftSetup: FirstTaskAction | undefined = setupAction && setupAgent && currentSession ? {
    label: setupAction.label, run: () => openAgentDetail(setupAgent.id, setupAction.section, currentSession.id),
  } : undefined;
  const [scheduleTarget, setScheduleTarget] = useState<
    { id: string; title: string } & ({ kind: 'group' } | { kind: 'direct' }) | 'all' | null
  >(null);

  useEffect(() => {
    if (!defaultDraftAgent || !currentSession?.isLocal || currentSession.agentId || currentSession.kind === 'group') return;
    updateSession(currentSession.id, { agentId: defaultDraftAgent });
  }, [currentSession, defaultDraftAgent, updateSession]);

  /** 换 Agent 后仍使用同一条会话，持久会话的上下文由服务端续接。 */
  const handleRebindAgent = useCallback(
    async (agentId: string) => {
      const target = currentSession;
      if (!target || target.kind === 'group' || target.agentId === agentId ||
          switchingSessionRef.current || modelSwitchingRef.current === target.id || activeSessionIds.includes(target.id)) return;
      const nextAgent = registry.getAgent(agentId);
      if (!nextAgent) return;
      if (isAssistantChat(target.id)) {
        await updateAssistantBinding(target, agentId, '');
        return;
      }

      let switchEvent: SessionSwitch | null = null;
      if (!target.isLocal) {
        switchingSessionRef.current = target.id;
        setAgentSwitchSession(target.id);
        try {
          const response = await api.post(`/api/sessions/${encodeURIComponent(target.id)}/handoff`, {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetAgentId: agentId, expectedAgentId: target.agentId ?? null }),
          });
          if (!response.ok) {
            const result = await response.json().catch(() => null);
            MessagePlugin.error(result?.error || t('chat.input.agentSwitchFailed'));
            if (response.status === 409) void fetchSessions();
            return;
          }
          const result = await response.json().catch(() => null);
          switchEvent = result?.switchEvent ?? null;
        } catch {
          MessagePlugin.error(t('chat.input.agentSwitchFailed'));
          return;
        } finally {
          switchingSessionRef.current = undefined;
          setAgentSwitchSession(undefined);
        }
      }
      if (switchEvent) addSessionSwitch(target.id, switchEvent);
      const previousName = target.agentId && registry.getAgent(target.agentId)?.name;
      const autoTitle = target.isLocal && (isAutoSessionTitle(target.title) || target.title === previousName);
      updateSession(target.id, { agentId, reasoningEffort: '', dangling: null, ...(autoTitle && { title: nextAgent.name }) });
      updateSessionModel(target.id, '');
      if (viewedSessionRef.current === target.id) {
        setSelectedModel('');
        if (resumePrompt?.sessionId === target.id) void resolveResumeConfirm('cancel');
      }
    },
    [currentSession, activeSessionIds, registry, fetchSessions, updateAssistantBinding, updateSession, updateSessionModel, addSessionSwitch, setSelectedModel, resumePrompt, resolveResumeConfirm]
  );

  /**
   * 切换主导航。
   *
   * ## 为什么这里要**同步**清掉当前会话（2026-10-18 修卡顿）
   *
   * 从设置页点「消息 / 通讯录」时，原先只 `navigate('/')`，会话 id 由
   * 「URL → sessionId」的 effect 在**渲染之后**清掉。于是这一帧里
   * `currentSession` 还在：
   *   ① React 先把整个 ChatPage 挂起来（整段聊天记录重渲染，
   *      消息里的 markdown 全部重新解析）；
   *   ② effect 跑完，session 变 null，ChatPage 立刻又被卸载。
   * 一次点击要付一次「完整挂载 + 完整卸载」的代价 —— 用户感受到的就是
   * 「从设置页切回消息/通讯录明显卡一下」，会话越长越明显。
   *
   * 现在在同一个 handler 里先清会话再导航：第一帧就没有 ChatPage，
   * 那一次昂贵的挂载根本不会发生。
   *
   * 注意「消息」页在**非**设置页时不清理 —— 那里点「消息」的语义是
   * 「回到消息栏」，右侧正在看的会话应该留着。
   */
  const handleNavigate = useCallback((key: NavKey) => {
    if (key === 'chats' && !isSettingsPage && nav === 'chats') {
      if (isKnowledgeSearch) closeKnowledgeSearch();
      return;
    }
    let target = key === 'chats' ? '/' : `/${key}`;
    if (key === 'extensions' && selectedExt) target += `/${selectedExt.kind}/${encodeURIComponent(selectedExt.name)}`;
    if (location.pathname === target && !location.search && !location.hash) return;
    setCurrentSessionId(null);
    navigate(target);
  }, [navigate, nav, isSettingsPage, isKnowledgeSearch, closeKnowledgeSearch, setCurrentSessionId, selectedExt, location]);

  /**
   * A37：设置从「整页路由」改成「弹窗」。
   *
   * 路由仍然是 `/settings`（深链、刷新、返回键都还能用），但界面上不再
   * 把主内容替换掉 —— 会话留在下面当背景，设置浮在上面。
   *
   * 关闭时要回到**打开它之前**那一页，而不是固定跳回首页：用户常常是
   * 「正在看某个会话 → 改个外观 → 关掉继续看」，跳回首页等于把上下文弄丢。
   */
  const handleOpenSettings = useCallback(() => {
    if (!isSettingsPage) navigate('/settings');
  }, [isSettingsPage, navigate]);

  const openKnowledgeSettings = useCallback(() => {
    navigate('/settings?section=knowledge');
  }, [navigate]);

  /**
   * 打开设置并定位到某条 Agent 的凭据行（A71）。
   *
   * 为什么带 `?agent=` 而不是只打开设置页：`method:'key'` 的条目（豆包 / Kimi /
   * WorkBuddy）的下一步就是"填一个 Key"，而设置页里有好几行凭据。只把用户送到
   * 门口、让他自己在一列里找，等于把「快捷」丢掉了一半。
   */
  const handleOpenCredential = useCallback(
    (agentId: string) => {
      // A129：自建厂商的 Key 归「自定义模型厂商」编辑器管，凭据列表里没有它的行 ——
      // 带 `?agent=` 过去会找不到锚点，直接落到那个分区。
      if (agentId.startsWith('custom-')) {
        navigate(`/settings?section=providers&provider=${encodeURIComponent(agentId)}`);
        return;
      }
      // 必须带 section=login：设置页默认停在「外观」，而凭据行只在
      // 「登录配置」里渲染 —— 不带的话 `?agent=` 的定位会静默失败，
      // 用户就被扔在外观页（这正是之前那个 bug）。
      navigate(`/settings?section=login&agent=${encodeURIComponent(agentId)}`);
    },
    [navigate]
  );

  const handleCloseSettings = useCallback(() => {
    const from = settingsReturnIndex.current;
    const current = window.history.state?.idx as number | undefined;
    if (from !== undefined && current !== undefined && current > from) navigate(from - current);
    else navigate(settingsReturnRef.current, { replace: true });
  }, [navigate]);

  /**
   * 删除一个自建 Agent（A114）。
   *
   * 后端会一并清掉定义、Key 与内存态。删完必须重拉名册，否则通讯录里
   * 还挂着这一条，点进去又是 404。detailAgent 也一并关掉 —— 它引用的
   * 就是刚被删掉的那个对象。
   */
  const handleDeleteCustomAgent = useCallback(
    async (agentId: string) => {
      const base = agentId.startsWith('customacp-')
        ? '/api/agents/custom-acp'
        : agentId.startsWith('customcli-')
          ? '/api/agents/custom-cli'
          : '/api/agents/custom';
      try {
        const res = await api.delete(`${base}/${encodeURIComponent(agentId)}`);
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          runtimeWarning?: string;
        };
        if (!res.ok) {
          MessagePlugin.warning(data.error || '删除失败');
          return;
        }
        if (data.runtimeWarning) MessagePlugin.warning(data.runtimeWarning);
        if (window.location.pathname === '/contacts' && new URLSearchParams(window.location.search).get('agent') === agentId) {
          closeAgentDetail();
        }
        await registry.load();
      } catch (err) {
        MessagePlugin.warning((err as Error).message || '删除失败');
      }
    },
    [closeAgentDetail, registry]
  );

  /**
   * 把内置 Agent 从列表移除 / 放回（可恢复）。
   *
   * `registry.hideAgent/showAgent` 内部已经重拉名册；这里只负责失败提示，
   * 以及移除后关掉正停在该条目的资料页 —— 它引用的对象已经从列表消失。
   */
  const handleHideBuiltinAgent = useCallback(
    async (agentId: string) => {
      const ok = await registry.hideAgent(agentId);
      if (!ok) {
        MessagePlugin.warning('移除 Agent 失败，请稍后重试');
        return;
      }
      if (window.location.pathname === '/contacts' && new URLSearchParams(window.location.search).get('agent') === agentId) {
        closeAgentDetail();
      }
    },
    [closeAgentDetail, registry]
  );

  const handleShowBuiltinAgent = useCallback(
    async (agentId: string) => {
      const ok = await registry.showAgent(agentId);
      if (!ok) MessagePlugin.warning('恢复 Agent 失败，请稍后重试');
      return ok;
    },
    [registry]
  );

  // Esc 关闭设置弹窗。弹窗的键盘出口是必备项 —— 鼠标在滑杆上时，
  // 用户最直觉的动作是「按 Esc」，而不是把指针移到右上角那个 × 上。
  useEffect(() => {
    if (!isSettingsPage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[data-workbench-palette], [data-organizer]')) handleCloseSettings();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isSettingsPage, handleCloseSettings]);

  /**
   * 追加/合并一条群聊消息。
   *
   * 合并而不是替换：流式过程中同一 id 的消息会来很多次，每次只带增量字段
   * （正文、思考、某个工具的状态）。整条替换会把没在那一次事件里出现的
   * 字段（contentBlocks、thinking）抹掉。
   */
  const upsertGroupMessage = useCallback(
    (sessionId: string, message: Message, beforeId?: string, replaceTailId?: string) => {
      setSessions(prev =>
        prev.map(s => {
          if (s.id !== sessionId) return s;
          if (replaceTailId) {
            const turn = lastTurn(s.messages);
            if (!turn || turn.prompt.id !== message.id || turn.tailId !== replaceTailId) return s;
            const messages = [...s.messages.slice(0, turn.index), { ...turn.prompt, content: message.content }];
            return { ...s, messages, messageCount: messages.length };
          }
          const idx = s.messages.findIndex(m => m.id === message.id);
          if (idx < 0) {
            const at = beforeId ? s.messages.findIndex(m => m.id === beforeId) : -1;
            if (at < 0) return { ...s, messages: [...s.messages, message] };
            return { ...s, messages: [...s.messages.slice(0, at), message, ...s.messages.slice(at)] };
          }
          const next = [...s.messages];
          next[idx] = { ...next[idx], ...message };
          return { ...s, messages: next };
        })
      );
    },
    [setSessions]
  );

  // 切换方式和独立验收都在保存成功后更新。旧群将验收编码在固定分工方式里。
  const handleOrchestrationChange = useCallback(
    async (mode: OrchestrationMode, groupAutoReview?: boolean) => {
      if (!currentSessionId) return false;
      const fixed = [mode, currentSession?.orchestration].find(m => m === 'leader' || m === 'supervisor');
      const patch = groupAutoReview !== undefined ? { groupAutoReview }
        : { orchestration: mode, ...(fixed ? { groupAutoReview: fixed === 'supervisor' } : {}) };
      try {
        const response = await api.patch(`/api/sessions/${currentSessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        if (!response.ok) throw new Error();
        updateSession(currentSessionId, patch);
        return true;
      } catch {
        MessagePlugin.error(t('newGroup.saveFailed'));
        return false;
      }
    },
    [currentSessionId, currentSession?.orchestration, updateSession, t]
  );

  /**
   * 改群成员（本地 + PATCH）。
   *
   * 建群时写第一批名单，之后由群聊成员栏的「邀请 / 移出」增量修改
   * （见 GroupMemberPanel）。两条路都走这里，落库形状一致。
   */
  const handleMembersChange = useCallback(
    (agentIds: string[]) => {
      if (!currentSessionId) return;
      updateSession(currentSessionId, {
        agentIds,
        groupReplyOwner: isGroupReplyOwner(currentSession?.groupReplyOwner, agentIds)
          ? currentSession.groupReplyOwner : undefined,
      });
      void api.patch(`/api/sessions/${currentSessionId}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentIds }),
      }).catch(err => console.error('保存群成员失败:', err));
    },
    [currentSessionId, currentSession?.groupReplyOwner, updateSession]
  );

  /**
   * 改群名。
   *
   * 本地先改（群聊头部立刻显示新名字），再 PATCH 持久化。
   *
   * ⚠️ 本地空壳会话（isLocal，从通讯录刚建、还没发过消息）**不发 PATCH** ——
   *    后端此刻还没有这条记录，请求必然 404，控制台会多一条无意义的报错。
   *    这类群的改名留在内存里，等首条消息落库时由 /api/group-chat 的
   *    `title` 字段一起带上（见 useGroupChat 的 title 选项）。
   */
  const handleRenameGroup = useCallback(
    (title: string) => {
      if (!currentSessionId) return;
      updateSession(currentSessionId, { title });
      const isLocal = sessions.find(s => s.id === currentSessionId)?.isLocal;
      if (isLocal) return;
      void api.patch(`/api/sessions/${currentSessionId}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      }).catch(err => console.error('保存群名失败:', err));
    },
    [currentSessionId, updateSession, sessions]
  );

  const handleSaveGroupMemory = useCallback(async (sessionId: string, text: string) => {
    const response = await api.patch(`/api/sessions/${sessionId}`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupMemory: text }),
    });
    if (!response.ok) {
      const { error } = await response.json();
      throw new Error(error || '协作指令保存失败');
    }
    updateSession(sessionId, { groupMemory: text.trim() ? text : undefined });
  }, [updateSession]);

  const handleGroupReplyOwnerChange = useCallback(async (id: string, groupReplyOwner: string) => {
    try {
      const response = await api.patch(`/api/sessions/${id}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ groupReplyOwner }),
      });
      if (!response.ok) throw new Error();
      updateSession(id, { groupReplyOwner });
    } catch {
      MessagePlugin.error(t('chat.groupReply.saveFailed'));
    }
  }, [t, updateSession]);

  const handleCreateGroup = useCallback<CreateGroup>(
    async (agentIds, { title, mode, groupReplyOwner, groupAutoReview, groupModels }) => {
      if (agentIds.length === 0) return false;
      const names = agentIds.map(id => registry.getAgent(id)?.name || id);
      const permissionMode = 'default';
      const groupTitle = title || names.slice(0, 3).join('、') + (names.length > 3 ? ' 等' : '');
      let newSession: Session;
      try {
        const response = await api.post('/api/sessions', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'group', title: groupTitle, agentIds, orchestration: mode, permissionMode, groupReplyOwner, groupAutoReview, groupModels }),
        });
        const { session: saved, error } = await response.json();
        if (!response.ok || !saved?.id) throw new Error(error || '创建群聊失败');
        newSession = {
          id: saved.id,
          title: groupTitle,
          model: saved.model,
          permissionMode,
          createdAt: new Date(saved.created_at),
          messages: [],
          kind: 'group',
          agentIds,
          orchestration: mode,
          groupReplyOwner,
          groupAutoReview,
        };
      } catch (error) {
        MessagePlugin.error(error instanceof Error ? error.message : '创建群聊失败');
        return false;
      }

      setSessions(prev => [newSession, ...prev]);
      setCurrentSessionId(newSession.id);
      navigate(`/chat/${newSession.id}`);
      return true;
    },
    [registry, setSessions, setCurrentSessionId, navigate]
  );

  /**
   * 权限档位是**会话级设置**（A123）。
   *
   * 这里原本是一个全局 `useState('default')`：芯片改的是它，而发消息时 `useChat`
   * 读的是 `currentSession.permissionMode` —— 两个来源永不相交。后果是「选了全放行、
   * 下一轮还是弹窗问授权」，而芯片上看不出任何异常（它显示的正是自己刚设的值）。
   * 现在读会话、写会话（PATCH 落库），与工作目录 / 思考档位走同一条链。
   *
   * 不需要「先记一个待用值」的中间态：芯片只在有 currentSession 时才渲染。
   */
  const permissionMode: PermissionMode = currentSession?.permissionMode ?? 'default';
  const setPermissionMode = useCallback(
    async (mode: PermissionMode) => {
      if (!currentSession || mode === permissionMode) return;
      const saved = await setSessionPermissionMode(currentSession.id, mode);
      if (saved === false) MessagePlugin.warning(t('chat.permission.saveFailed'));
      // A turn that keeps its old permission is explained next to the selector.
      const runs = activeRuns.filter(run => run.sessionId === currentSession.id);
      if (saved && activeSessionIds.includes(currentSession.id) && runs.some(run => run.permissionScope === 'live')) {
        MessagePlugin.info(t('chat.permission.liveChange'));
      }
    },
    [currentSession, permissionMode, activeSessionIds, activeRuns, setSessionPermissionMode]
  );

  /**
   * 单栏模式下「该显示哪一栏」。
   *
   * 判据是「用户是否正在看某个具体对象」：打开了资料页或会话 → 显示内容区；
   * 否则显示列表。宽屏下两栏同时显示，这个判断不参与。
   */
  /**
   * 单栏模式（窄屏）下「列表栏」与「内容区」互斥。
   *
   * A117：项目详情也算内容区 —— 否则窄屏点一个项目，右侧的详情根本不渲染，
   * 看起来像「点了没反应」。
   */
  const showContent = isAttention || nav === 'insights' || (isKnowledgeSearch ? !!knowledgeSelected : (
    !!chatArchiveKey ||
    !!detailAgent ||
    !!currentSession ||
    nav === 'extensions' ||
    (nav === 'memory' && !!memorySelected)
  ));
  const showColumn = !isAttention && nav !== 'extensions' && nav !== 'insights' && (!compact || !showContent);

  // 群成员没有统一的工作目录。群设置和纯网页预览共用右栏，单聊工作区偏好独立。
  const workChat = nav === 'chats' && !isKnowledgeSearch && !chatArchiveKey ? currentSession : undefined;
  const workInbox = useWorkInbox(isAttention, attentionItems,
    !isSettingsPage && workChat && isMessagesLoaded(workChat.id) && (!compact || showContent) ? workChat.id : undefined);
  const assistantPresence = useAssistantPresence(workInbox, childHub.nodes, activeSessionIds.length,
    !!personalAssistant && !personalAssistant.archivedAt, workChat?.id === ASSISTANT_SESSION_ID, workChat?.id);
  const visibleReply = !isSettingsPage && !childHub.selected && workChat ? incoming.get(workChat.id) : undefined;
  const seeingReply = useReadVisibleReply(workChat, visibleReply, !!workChat && activeSessionIds.includes(workChat.id),
    isMessagesLoaded(workChat?.id), loadSessionMessages, markRead);
  const unreadReplies = useMemo(() => {
    if (!seeingReply || !visibleReply) return incoming;
    const other = new Map(incoming);
    other.delete(visibleReply.sessionId);
    return other;
  }, [incoming, seeingReply, visibleReply]);
  const sessionFlags = useSessionFlags();
  const unreadCount = useMemo(() => sessions.reduce((count, session) => session.archivedAt ? count :
    count + (unreadReplies.get(session.id)?.count ?? (sessionFlags[session.id]?.unread ? 1 : 0)), 0),
    [sessions, unreadReplies, sessionFlags]);
  const writable = workChat && !workChat.archivedAt ? workChat : undefined;
  const jimeng = writable ? jimengContacts(writable) : [];
  const [canvasPicker, setCanvasPicker] = useState<{id: string; resume: boolean}>();
  const pickingCanvas = canvasPicker && canvasPicker.id === writable?.id && jimeng.length > 0;
  const [groupPane, setGroupPane] = useState<{ id: string; view: GroupSettingsTarget } | { id: string; view: 'home' } | { id: string; view: 'browser' }>();
  const activeGroupPane = writable?.kind === 'group' && groupPane?.id === writable.id ? groupPane : undefined;
  const groupBrowserAvailable = writable?.kind === 'group' && hasInAppBrowser();
  const groupSettings = activeGroupPane?.view === 'home' || activeGroupPane?.view === 'browser' ? undefined : activeGroupPane;
  const groupWorkspaceOpen = !!activeGroupPane && !groupSettings;
  function openGroupHome() {
    setCanvasPicker(undefined);
    if (groupBrowserAvailable) setGroupPane({ id: writable.id, view: 'home' });
  }
  function handleGroupSettings(target: GroupSettingsTarget) {
    setCanvasPicker(undefined);
    if (writable?.kind !== 'group') return;
    setFocusedWorkspaceSession(null);
    setGroupPane(target === 'settings' && groupSettings ? undefined : { id: writable.id, view: target });
  }
  const libraryKey = isKnowledgeSearch ? knowledgeSelected : chatArchiveKey;
  const [libraryBrowser, setLibraryBrowser] = useState<string>();
  const libraryBrowserOpen = !!libraryKey && libraryBrowser === libraryKey;
  const libraryFocused = libraryBrowserOpen && focusedWorkspaceSession === libraryKey;
  useEffect(() => setLibraryBrowser(undefined), [libraryKey]);
  const closeGroupSettings = useCallback(() => setGroupPane(pane => pane?.view === 'browser' || pane?.view === 'home' ? pane : undefined), []);
  useEffect(() => setGroupPane(undefined), [writable?.id]);
  /**
   * C2：窄窗里工作区不再占列宽，改成浮层抽屉。
   *
   * 1100px 以下让工作区浮在聊天列上，优先给回复留出阅读宽度。
   * 左侧列表仍按自己的断点切换，抽屉宽度不能越过聊天列。
   */
  const drawerWorkspace = useMediaQuery('(max-width: 1100px)');
  // 新会话先露出输入框。只隐藏会挡住聊天的抽屉，保留工作区偏好。
  const hideDraftDrawer = drawerWorkspace && currentSession?.id === hiddenWorkspaceForDraft;
  const projectTaskId = currentSession && returnProjectId && currentSession.projectId === returnProjectId && currentSession.cwd
    ? taskWorkspaceId ?? undefined : undefined;
  const [taskWorkspaceOverride, setTaskWorkspaceOverride] = useState<{ id: string; open: boolean }>();
  const taskWorkspaceVisible = taskWorkspaceOverride?.id === projectTaskId ? taskWorkspaceOverride?.open : !drawerWorkspace;
  const showWorkspace =
    (projectTaskId ? !!taskWorkspaceVisible : workspaceOpen && !hideDraftDrawer) && !!currentSession && currentSession.kind !== 'group';
  const rightWorkspaceVisible = showWorkspace || groupWorkspaceOpen;
  const workspaceFocused = rightWorkspaceVisible && focusedWorkspaceSession === currentSession?.id;
  const chatPaneRef = useRef<HTMLDivElement>(null);
  const workspaceCoversChat = rightWorkspaceVisible && (drawerWorkspace || workspaceFocused);
  useLayoutEffect(() => {
    if (chatPaneRef.current) chatPaneRef.current.inert = workspaceCoversChat;
  }, [workspaceCoversChat, currentSession?.id, nav]);

  const [requestedReview, setRequestedReview] = useState<PullRequestWatchItem>();
  const [gitTarget, setGitTarget] = useState<string>();
  const [isolating, setIsolating] = useState<{ sessionId: string; cwd: string }>();
  const sharedDirectory = currentSession?.cwd && currentSession.kind !== 'group' && sessions.some(other =>
    other.id !== currentSession.id && activeSessionIds.includes(other.id) && matchesConversationProject(currentSession.cwd!, other.cwd));
  const createWorktree = !currentSession?.cwd || isAssistantChat(currentSession.id) || projectTaskId ||
    !currentSession.agentId || activeSessionIds.includes(currentSession.id) ? undefined : async () => {
      const { id, cwd } = currentSession;
      if (!cwd) return;
      if (hasWorkspaceDraft(id, cwd)) {
        MessagePlugin.info('请先保存编辑器草稿，再创建独立工作树。');
        return;
      }
      if (currentSession.isLocal && !await updateConversation(id, { cwd })) return;
      setIsolating({ sessionId: id, cwd });
    };
  const openWorkspace = async () => {
    if (currentSession?.isLocal && currentSession.cwd && !await updateConversation(currentSession.id, { cwd: currentSession.cwd })) return;
    if (currentSession?.id === hiddenWorkspaceForDraft) setHiddenWorkspaceForDraft(undefined);
    if (projectTaskId) setTaskWorkspaceOverride({ id: projectTaskId, open: true });
    else if (!workspaceOpen) setWorkspaceVisibility(true);
  };

  const hideWorkspace = useCallback(() => {
    setCanvasPicker(undefined);
    setGitTarget(undefined);
    setRequestedReview(undefined);
    setFocusedWorkspaceSession(null);
    if (groupWorkspaceOpen) setGroupPane(undefined);
    else if (projectTaskId) setTaskWorkspaceOverride({ id: projectTaskId, open: false });
    else setWorkspaceVisibility(false);
  }, [groupWorkspaceOpen, projectTaskId, setWorkspaceVisibility]);

  const handlePrFeedback = async (id: string, note: string) => {
    if (!sessions.some(session => session.id === id)) await fetchSessions();
    appendDraftToSession(id, note);
    setRequestedReview(undefined);
    if (currentSessionId !== id) handleSelectSession(id);
    if (workspaceCoversChat) hideWorkspace();
    MessagePlugin.success('审查反馈已加入原会话草稿，核对后发送。');
  };

  const closeWorkspace = useCallback(() => {
    hideWorkspace();
    requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>('[data-right-panel-toggle]')?.focus({ preventScroll: true });
    });
  }, [hideWorkspace]);

  useEffect(() => {
    setFocusedWorkspaceSession(null);
    setCanvasPicker(undefined);
  }, [currentSession?.id, libraryKey]);

  // WorkspacePanel 只消费一次待打开的网址或文件。这里负责打开对应会话的面板。
  useEffect(() => {
    const onOpenRequest = (ev: Event) => {
      const { url, file } = (ev as CustomEvent<{ url?: string; file?: boolean }>).detail ?? {};
      if (!url && !file) return;
      setCanvasPicker(undefined);
      if (libraryKey && hasInAppBrowser()) {
        if (file) ev.preventDefault();
        setLibraryBrowser(libraryKey);
        return;
      }
      if (!currentSession || (currentSession.kind === 'group' && !groupBrowserAvailable)) {
        clearPendingWorkspaceRequest();
        if (url) void openInSystemBrowser(url);
        return;
      }
      if (file) ev.preventDefault(); // 当前会话已接管文件预览。
      if (currentSession.kind === 'group') {
        setGroupPane({ id: currentSession.id, view: 'browser' });
        return;
      }
      setHiddenWorkspaceForDraft(id => id === currentSession.id ? undefined : id);
      if (projectTaskId) setTaskWorkspaceOverride({ id: projectTaskId, open: true });
      else setWorkspaceVisibility(true);
    };
    window.addEventListener(WORKSPACE_OPEN_URL_EVENT, onOpenRequest);
    return () => window.removeEventListener(WORKSPACE_OPEN_URL_EVENT, onOpenRequest);
  }, [currentSession, groupBrowserAvailable, libraryKey, projectTaskId, setWorkspaceVisibility]);

  /** 单栏模式的返回：回到列表（清掉会话与资料页） */
  const handleBackToList = useCallback(() => {
    setCurrentSessionId(null);
    navigate('/');
  }, [navigate, setCurrentSessionId]);

  /** 旧 `fromProject` 上下文返回时，回到该项目筛选下的会话列表（不再回项目详情页）。 */
  const backToProjectSessions = useCallback(() => {
    const cwd = projects.find(p => p.id === returnProjectId)?.path || currentSession?.cwd || '';
    setCurrentSessionId(null);
    navigate(cwd ? `/?project=${encodeURIComponent(cwd)}` : '/');
  }, [projects, returnProjectId, currentSession?.cwd, navigate, setCurrentSessionId]);

  /**
   * 折叠钮在当前页是否可用。
   *
   * 只有「当前页确实有内容可看」时才允许收起二级栏：否则收起后主区只剩
   * 一句「从左侧选一个…」，而左侧那块正是唯一的入口 —— 通讯录 / 扩展页
   * 都有这个死路（空态把用户指回一块被藏起来的列表），会话页在没有选中
   * 会话时同理。窄屏（≤899px）本来就是列表与内容二选一，收起没有意义。
   */
  const canCollapseSidebar =
    showColumn && !compact &&
    (chatArchiveKey ? !!localChatKey : isKnowledgeSearch
      ? !!knowledgeSelected
      : nav === 'contacts'
          ? !!detailAgent
          : nav === 'memory'
            ? !!memorySelected
            : !!currentSession);

  /** 真正生效的收起状态 = 用户意愿 + 当前页允许收起 */
  const collapsedSidebar = sidebarCollapsed && canCollapseSidebar;
  const openWatchedReview = async (id: string, item: PullRequestWatchItem) => {
    if (item.projectId && item.taskId) {
      await openTaskWorkspace(item.projectId, id, item.taskId);
      setTaskWorkspaceOverride({ id: item.taskId, open: true });
    } else {
      if (!sessions.some(s => s.id === id)) await fetchSessions();
      handleSelectSession(id);
      if (sessions.find(s => s.id === id)?.kind !== 'group') setWorkspaceVisibility(true);
    }
    setRequestedReview(item);
  };

  const [palette, setPalette] = useState<QuickActionRequest>();
  const [boardOpen, setBoardOpen] = useState(false);
  const [compare, setCompare] = useState<{ id: string; prompt: string }>();
  const [taskRequest, setTaskRequest] = useState(0);
  const [requestedFile, setRequestedFile] = useState<{ id: string; cwd: string; file: FileHit }>();
  // Opening a shell is explicit per conversation and folder, even if another terminal is already running.
  const [terminalFolders, setTerminalFolders] = useState(() => new Map<string, string>());
  const terminalOpen = !!writable?.cwd && terminalFolders.get(writable.id) === writable.cwd;
  const toggleTerminal = () => {
    if (!writable?.cwd) return;
    const { id, cwd } = writable;
    setTerminalFolders(previous => {
      const next = new Map(previous);
      if (previous.get(id) === cwd) next.delete(id);
      else next.set(id, cwd);
      return next;
    });
  };
  const quickCommands: QuickAction[] = ['new-chat', 'tasks', 'task-board', 'inbox', 'dispatch', 'organize'];
  if (workChat?.messages.length) quickCommands.push('chat-find', 'chat-files');
  if (writable) {
    if (fleet.hosts.length && !writable.isLocal) quickCommands.push('transfer');
    quickCommands.push('reference', 'compare');
    if (writable.kind !== 'group') {
      quickCommands.push('workspace');
      if (createWorktree) quickCommands.push('worktree');
      if (writable.messages.length) quickCommands.push('branch');
    }
  }
  quickCommands.push('settings');
  const openWorkSession = async (id: string, messageId?: string) => {
    if (id.startsWith('native-monitor:')) return openNativeActivity(id.slice('native-monitor:'.length), handleSelectChatArchive);
    setPalette(undefined);
    if (!sessions.some(s => s.id === id)) await fetchSessions();
    if (workspaceCoversChat) hideWorkspace();
    handleSelectSession(id, undefined, undefined, messageId);
  };
  const insertQuote = (id: string, text: string) => {
    appendDraftToSession(id, text);
    setPalette(undefined);
    if (workspaceCoversChat) hideWorkspace();
    MessagePlugin.success(getLocale() === 'en' ? 'Added to draft' : '已加入草稿');
  };
  const runAction = async (action: QuickAction, query?: string) => {
    setPalette(undefined);
    if (action === 'new-chat') return handleNewTask();
    if (action === 'task-board') return setBoardOpen(true);
    if (action === 'chat-find' || action === 'chat-files') {
      if (workChat) {
        if (workspaceCoversChat) hideWorkspace();
        openConversationTool(workChat.id, action);
      }
      return;
    }
    if (action === 'organize') { openOrganizer(workChat?.isLocal ? undefined : workChat?.id); return; }
    if (action === 'settings') return handleOpenSettings();
    if (action === 'inbox') return navigate('/attention');
    if (action === 'dispatch') return fleet.showDialog({ kind: 'dispatch', prompt: query ?? (writable ? inputValue : '') });
    if (action === 'transfer') {
      if (!fleet.hosts.length || !writable || writable.isLocal) {
        MessagePlugin.info(getLocale() === 'en' ? 'Connect an SSH workspace and open a saved chat first.' : '请先连接 SSH 工作区，并打开已保存的会话。');
        return;
      }
      return fleet.showDialog({ kind: 'transfer', hostId: 'local', sessionId: writable.id });
    }
    if (action === 'tasks') {
      setTaskRequest(n => n + 1);
      return openWorkSession(ASSISTANT_SESSION_ID);
    }
    if (action === 'search' || action === 'agent' || action === 'project') {
      if (action !== 'agent') void fetchProjects();
      setPalette({ action, query });
      return;
    }
    if (!writable) return;
    const { id, cwd } = writable;
    if (action === 'compare' || action === 'file') {
      if (action === 'file' && (!cwd || writable.kind === 'group')) {
        MessagePlugin.info(getLocale() === 'en' ? 'Choose a working directory in a direct chat first.' : '请先在单聊里选择工作目录。');
        return;
      }
      if (writable.isLocal && !await updateConversation(id, { cwd })) return;
      if (viewedSessionRef.current !== id) return;
      if (action === 'compare') setCompare({ id, prompt: query ?? inputValue });
      else setPalette({ action, query });
    } else if (action === 'reference') setPalette({ action, query });
    else if (action === 'workspace') await openWorkspace();
    else if (action === 'worktree' && createWorktree) await createWorktree();
    else if (action === 'model') setModelSwitchSession(id);
    else if (action === 'branch' && quickCommands.includes('branch')) handleBranch(writable.messages[writable.messages.length - 1]);
    else MessagePlugin.info(getLocale() === 'en' ? 'This action is unavailable in this chat.' : '当前会话暂时不能执行此操作。');
  };
  const latestAction = useRef(runAction);
  latestAction.current = runAction;
  useEffect(() => {
    const run = (event: Event) => {
      const { action, query } = (event as CustomEvent<QuickActionRequest>).detail;
      void latestAction.current(action, query);
    };
    const keys = (e: KeyboardEvent) => {
      if (e.isComposing || e.repeat || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey) || !['k', ','].includes(e.key.toLowerCase())) return;
      if (e.composedPath().some(node => node instanceof HTMLElement && node.closest('[data-terminal-host]'))) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === ',') {
        if (!document.querySelector('[data-settings-modal], [data-workbench-palette], .clab-feature-modal, [role="alertdialog"]')) {
          void latestAction.current('settings');
        }
        return;
      }
      if (document.querySelector('[data-workbench-palette]')) setPalette(undefined);
      else if (!document.querySelector('.clab-feature-modal, [role="alertdialog"]')) void latestAction.current('search');
    };
    window.addEventListener('clab:quick-action', run);
    window.addEventListener('keydown', keys, true);
    return () => {
      window.removeEventListener('clab:quick-action', run);
      window.removeEventListener('keydown', keys, true);
    };
  }, []);
  useEffect(() => {
    setPalette(undefined);
    setCompare(undefined);
    setRequestedFile(undefined);
    if (currentSessionId !== ASSISTANT_SESSION_ID) setTaskRequest(0);
  }, [currentSessionId, viewLocation.pathname]);

  const openCanvas = () => {
    if (!writable) return;
    if (writable.kind === 'group') setGroupPane({id:writable.id, view:'browser'});
    else void openWorkspace();
    setCanvasPicker({id:writable.id, resume:true});
  };
  const detailsAction = writable && !detailAgent && (
    <>
    {jimeng.length > 0 && <JimengCanvasButton onClick={openCanvas}/>}
    <ChatMeterButton key={'meter:' + writable.id} session={writable} getAgent={registry.getAgent}
      busy={activeSessionIds.includes(writable.id)} runs={activeRuns.filter(run => run.sessionId === writable.id)} />
    <ConversationDetailsButton key={writable.id} session={writable} childHub={childHub}
      onGit={() => { setRequestedReview(undefined); setGitTarget(writable.id); void openWorkspace(); }}
      onSchedules={() => setScheduleTarget({ id: writable.id, title: writable.title, kind: writable.kind ?? 'direct' })}
      onMessage={id => {
        if (workspaceCoversChat) hideWorkspace();
        if (groupSettings && drawerWorkspace) closeGroupSettings();
        navigate({ pathname: '/chat/' + encodeURIComponent(writable.id), search: location.search,
          hash: '#msg-' + encodeURIComponent(id) }, { replace: true });
      }} />
    </>
  );
  const renderChatHeader = (assistantTools?: ReactNode) => currentSession && currentSession.kind !== 'group' && (
    <ChatHeader assistantTools={assistantTools} detailsAction={detailsAction}
      assistantTopics={isAssistantChat(currentSession.id) ? <AssistantTopics sessions={sessions} active={currentSession.id} onOpen={openWorkSession} /> : undefined}
      agent={currentAgent}
      onOpenSession={openWorkSession}
      authRequired={authRequired}
      hideStatus={lastAgentFailure === 'native'}
      fallbackTitle={currentSession.title || '新对话'}
      // 首条消息之前，Agent 显示在输入区，顶栏保留「新会话」。
      isNewChatShell={
        isMessagesLoaded(currentSession.id) &&
        !messageLoadFailures.has(currentSession.id) &&
        currentSession.messages.length === 0
      }
      // 单聊使用顶部徽标，群聊在群设置中选择项目。
      cwd={currentSession.cwd}
      onCwdChange={projectTaskId ? undefined : cwd => currentSession.isLocal && showWorkspace && cwd
        ? void updateConversation(currentSession.id, { cwd })
        : void setSessionCwd(currentSession.id, cwd).catch(error => MessagePlugin.error(error.message))}
      onBack={compact ? handleBackToList : undefined}
      sessionId={currentSession.id}
      sessionTitle={currentSession.title}
    />
  );

  const renderConversationList = (archivedOnly: boolean) => (
    <ConversationList
      archivedOnly={archivedOnly}
      firstAction={!archivedOnly && compact ? firstAction : undefined}
      unreadReplies={unreadReplies}
      activeRuns={activeRuns}
      assistantInbox={workInbox}
      assistantPresence={assistantPresence}
      childHub={childHub}
      sessions={sessions}
      currentSessionId={currentSessionId}
      authRequired={authRequired}
      selectedArchiveKey={chatArchiveKey}
      libraryRevision={libraryChange.revision}
      initialScope={archivedOnly ? undefined : { agent: viewParams.get('agent') ?? '', project: linkedProject }}
      initialQuery={archivedOnly ? '' : viewParams.get('q') ?? ''}
      onBackToProject={!archivedOnly && returnProjectId ? backToProjectSessions : undefined}
      hidden={!archivedOnly && (!showColumn || collapsedSidebar)}
      runningIds={activeSessionIds}
      getAgent={registry.getAgent}
      onNewTask={handleNewTask}
      onOpenSchedules={() => setScheduleTarget('all')}
      onOpenKnowledgeSearch={(scope, query) => {
        const pathname = currentSessionId ? `/chat/${encodeURIComponent(currentSessionId)}/knowledge` : '/chat/knowledge';
        const search = new URLSearchParams();
        if (scope.agent) search.set('agent', scope.agent);
        if (scope.project) search.set('project', scope.project);
        if (query) search.set('q', query);
        navigate(search.size ? `${pathname}?${search}` : pathname);
      }}
      onOpenLocalConversation={key => {
        if (archivedOnly && key === chatArchiveKey) handleCloseSettings();
        else handleSelectChatArchive(key);
      }}
      onCloseLocalConversation={closeChatArchive}
      onAddContacts={handleAddContacts}
      onSelect={handleSelectSession}
      onConversationMenu={openConversationMenu}
      onPinConversation={handlePinConversation}
      onArchiveConversation={handleArchiveSession}
      onUpdateLocal={changeLibraryConversation}
      compact={archivedOnly || compact}
      onStartGroup={() => setGroupDialogOpen(true)}
    />
  );

  return (
    /*
     * 纵向两段：自绘标题栏（40px 固定）+ 三栏主体。
     *
     * 标题栏**不在**三栏里，而是压在它们上面横贯整窗 —— 这样它才能盖住
     * 系统画的那三个窗口控件（`titleBarOverlay` 画在页面之上、右上角），
     * 而左侧的导航条与列表栏从它下面开始。见 TitleBar.tsx 的注释。
     *
     * 主体必须 `min-h-0 flex-1`：flex 子项默认 `min-height: auto`，
     * 消息列表一旦变长就会把整行撑出视口，`h-screen` 也拦不住。
     */
    <AssistantHandoffContext.Provider value={handleHandoffToAssistant}>
    <div className="flex h-screen w-screen flex-col overflow-hidden">
      <OrganizerHost sessions={sessions} getAgent={registry.getAgent} />
      {childHub.selected && <ChildDialog key={childHub.selected} hub={childHub} sessions={sessions}
        unread={incoming.get(childHub.selected)} markRead={markRead} manuallyUnread={!!sessionFlags[childHub.selected]?.unread}
        go={openWorkSession} pin={handlePinConversation} draft={appendDraftToSession}
        update={id=>void loadSessionMessages(id,true)}/>}
      <GuestController title={id => sessions.find(s => s.id === id)?.title ?? ''}
        onUpdated={id => { void loadSessionMessages(id, true); }} />
      <ConversationActions
        childHub={childHub}
        unreadReplies={unreadReplies}
        markRead={markRead}
        menu={conversationMenu}
        onClose={closeConversationMenu}
        sessions={sessions}
        selectedId={currentSessionId}
        runningIds={activeSessionIds}
        getAgent={registry.getAgent}
        projects={projects}
        projectsLoading={projectsLoading}
        loadProjects={() => { void fetchProjects(); }}
        onRename={(id, title) => void updateConversation(id, { title })}
        onTogglePin={handlePinConversation}
        onMoveProject={async (id, cwd) => {
          if (await updateConversation(id, { cwd })) void fetchProjects();
        }}
        onSetSection={(id, sidebarSection) => void updateConversation(id, { sidebarSection, pinned: false })}
        onFork={forkConversation}
        onForward={id => setForwardSource({ id })}
        onCopyMarkdown={handleCopyConversation}
        onExport={handleExportSession}
        onOpenWindow={handleOpenConversationWindow}
        onArchive={handleArchiveSession}
        onDelete={handleDeleteSession}
        onUpdateLocal={(key, patch) => void changeLibraryConversation(key, patch)}
        onDeleteLocal={(key, nativeTarget) => changeLibraryConversation(key, undefined, nativeTarget)}
      />
      {forwardingSession && <HandoffDialog source={forwardingSession} messageId={forwardSource?.messageId}
        sessions={sessions} agents={registry.agents} onSend={forwardConversation} onClose={() => setForwardSource(undefined)} />}
      {/* 窄窗会卸载会话列表，建群草稿需在窗口缩放时保留。 */}
      {groupDialogOpen && <NewGroupDialog open agents={registry.agents}
        groups={sessions.filter(s => s.kind === 'group' && !s.archivedAt)}
        getAgent={registry.getAgent} groupAssistant={groupAssistant}
        onClose={closeGroupDialog} onCreate={handleCreateGroup}
        onOpenGroup={id => { closeGroupDialog(); handleSelectSession(id); }} />}
      <TitleBar
        compact={compact}
        panelControls={writable && !detailAgent && (
          <ConversationPanels key={writable.id} session={writable}
            terminalOpen={terminalOpen} onToggleTerminal={toggleTerminal}
            rightOpen={writable.kind === 'group' ? !!activeGroupPane : showWorkspace}
            onToggleRight={() => {
              if (rightWorkspaceVisible) closeWorkspace();
              else if (groupSettings) closeGroupSettings();
              else if (groupBrowserAvailable) openGroupHome();
              else if (writable.kind === 'group') handleGroupSettings('settings');
              else void openWorkspace();
            }} />
        )}
        sidebarCollapsed={collapsedSidebar}
        canCollapseSidebar={canCollapseSidebar}
        onToggleSidebar={toggleSidebarCollapsed}
      />
      {/* 跟随鼠标的玻璃反光。固定定位 + `pointer-events: none`，不参与布局；
          只在窗口真有 acrylic 材质时（`data-clab-glass=1`）才亮，见组件注释。 */}
      <CursorGlow />

      <div
        className="relative flex min-h-0 flex-1 overflow-hidden"
        style={{
          backgroundColor: 'var(--tc-surface-content)',
          // A103（需求）：全局各栏微圆角。两件事必须一起做才看得见圆角 ——
          //   ① 这一层加 6px 内缩：最左/最右的栏不再顶到窗口边，圆角处露出的
          //      是这块画布（内容面白）而不是被窗口裁掉；
          //   ② `gap` 让栏与栏之间留缝：紧贴的两块圆角只会拼出一个梭形缺口。
          // 画布沿用内容面白，不引入第五种表面色 —— 消息区本来就是这块白，
          // 栏目是浮在它上面的几张圆角卡片。
          padding: 'var(--tc-column-gap)',
          gap: 'var(--tc-column-gap)',
        }}
      >
        {/* A37：设置不再替换主内容，而是浮在它上面（见下面的弹窗）。
            主界面继续渲染 —— 遮罩后面能看见原来的会话，关掉就接着看。 */}
        <>
          {fleet.dialog && <FleetDialogs onLocal={openWorkSession} onRefresh={fetchSessions} />}
          {boardOpen && <TaskBoard agents={contactAgents.filter(agent => agent.status.availability === 'ready' || agent.status.onDemand)}
            initialTask={projectTaskId || undefined} initialProject={currentSession?.projectId}
            onOpen={(project, session, task) => { setBoardOpen(false); void openTaskWorkspace(project, session, task); }}
            onProjectsChanged={() => void fetchProjects()} onClose={() => setBoardOpen(false)} />}
          {palette && <WorkbenchPalette key={palette.action} request={palette} session={workChat}
            sessions={sessions} agents={contactAgents} projects={projects} commands={quickCommands}
            onSession={openWorkSession} onCommand={action => void runAction(action)} onClose={() => setPalette(undefined)}
            onInsert={text => { if (writable) insertQuote(writable.id, text); }}
            onFile={file => {
              if (!writable?.cwd) return;
              setPalette(undefined);
              setRequestedReview(undefined);
              setRequestedFile({ file, id: writable.id, cwd: writable.cwd });
              void openWorkspace();
            }}
            onAgent={id => { setPalette(undefined); openAgentDetail(id); }}
            onProject={path => { setPalette(undefined); setCurrentSessionId(null); navigate('/?project=' + encodeURIComponent(path)); }} />}
          {compare && compare.id === writable?.id && <SolutionComparison sessionId={compare.id} initialPrompt={compare.prompt}
            onClose={() => setCompare(undefined)} onRefresh={fetchSessions} onOpenSession={openWorkSession}
            onAdopt={text => insertQuote(compare.id, text)} />}
          {!isAttention && <PullRequestWatchAlerts onOpen={openWatchedReview} items={workInbox.watches} />}
          {!isAttention && !isSettingsPage && <ReturnBrief sessions={sessions} running={activeSessionIds}
            unread={incoming} inbox={workInbox} guests={guestCount}
            onInbox={() => navigate('/attention')} onSession={openWorkSession} />}
          {isolating && <SessionWorktreeDialog sessionId={isolating.sessionId} cwd={isolating.cwd}
            onCancel={() => setIsolating(undefined)} onCreated={(cwd, branch) => {
              updateSession(isolating.sessionId, { cwd, isLocal: false });
              setIsolating(undefined);
              MessagePlugin.success('已切换到 ' + branch);
            }} />}
          <div
            data-workspace-sidebar
            data-list-visible={showColumn && !collapsedSidebar ? '' : undefined}
            className={`flex min-h-0 min-w-0 ${compact && showColumn && !collapsedSidebar ? 'flex-1' : 'shrink-0'}`}
          >
            <NavRail
              active={isSettingsPage ? 'settings' : isAttention ? 'attention' : isKnowledgeSearch || chatArchiveKey ? 'chats' : nav}
              attentionCount={workInbox.count + guestCount}
              attentionReady={workInbox.ready}
              unreadCount={unreadCount}
              onNavigate={handleNavigate}
              onOpenSharedModels={() => navigate('/settings?section=providers&sources=1')}
              onOpenSettings={handleOpenSettings}
              onOpenKnowledge={openKnowledgeSettings}
              compact={compact}
            />
            {/* 本机会话在窄窗下先藏起聊天列表，返回时接着用原来的搜索和筛选。 */}
            {(isKnowledgeSearch || chatArchiveKey || (showColumn && !collapsedSidebar) || (nav === 'chats' && collapsedSidebar) || nav === 'contacts') && (isKnowledgeSearch ? (
              <LibraryListPanel
                selectedKey={knowledgeSelected}
                initialProject={linkedProject}
                initialAgent={viewParams.get('agent') ?? ''}
                initialQuery={viewParams.get('q') ?? ''}
                onSelect={openKnowledgeResult}
                onBack={returnProjectId ? backToProjectSessions : closeKnowledgeSearch}
                backLabel={returnProjectId ? t('chat.actions.backChats') : undefined}
                onOpenChat={handleSelectSession}
                activeSessionId={knowledgeSessionId}
                compact={compact}
                hidden={!showColumn || collapsedSidebar}
              />
            ) : nav === 'chats' || chatArchiveKey ? (
              renderConversationList(false)
            ) : nav === 'memory' ? (
              <MemoryListPanel
                selectedKey={memorySelected ?? (compact ? null : DEFAULT_MEMORY_VIEW)}
                onSelect={openMemoryView}
                compact={compact}
              />
            ) : (
              <ContactsPanel
                hidden={!showColumn || collapsedSidebar}
                agents={contactAgents}
                hiddenAgents={hiddenContactAgents}
                comingSoon={registry.comingSoon}
                loading={registry.loading}
                probing={registry.probing}
                error={registry.error}
                onProbe={registry.probe}
                onProbeOne={handleProbeAgent}
                onHideAgent={handleHideBuiltinAgent}
                onShowAgent={handleShowBuiltinAgent}
                onViewDetail={openAgentDetail}
                onStartChat={handleStartFreshChat}
                selectedAgentId={detailAgentId}
                onLoginStatusChanged={registry.load}
                onStartConnectedAgent={handleStartConnectedAgent}
                compact={compact}
                onOpenCredential={handleOpenCredential}
                keyword={contactsKeyword}
                onKeywordChange={setContactsKeyword}
                onNoMatchChange={setContactsNoMatch}
              />
            ))}
          </div>

            {/* 列表栏与内容区之间的宽度拖拽手柄。
                只在宽屏、且列表栏真的在场时渲染 —— 单栏模式下两栏互斥，
                中间没有缝可拖。手柄自己用负边距把 5px 的占位抵掉，所以
                渲染它不会让主内容右移、也不会在接缝处露一条异色竖带
                （见 SidebarResizer.tsx 的「手柄不占布局宽度」）。 */}
            {showColumn && !compact && !collapsedSidebar && <SidebarResizer />}

            {/* 右侧：会话内容。
                A103：这一层**不再自己铺底色** —— 底色交给里面的聊天列，
                这样「聊天列 / 工作区」之间才能露出 6px 缝（露的是外层画布的白），
                两块的圆角才都看得见。main 只是定位容器。 */}
            {showContent || !compact ? (
              <main
                className="flex min-w-0 flex-1 flex-col"
              >
                {isAttention ? (
                  <AttentionInbox items={attentionItems} guestCount={guestCount}
                    work={workInbox} onSession={openWorkSession} onReview={openWatchedReview}
                    sessionTitle={id => sessions.find(s => s.id === id)?.title || t('nav.attention')}
                    onOpen={item => item.source === 'assistant'
                      ? handleSelectSession(item.sessionId, undefined, undefined, item.messageId)
                      : handleSelectSession(item.sessionId, item.decision.answer ? undefined : item.decision.id, item.chapterId)} />
                ) : isKnowledgeSearch || chatArchiveKey ? (
                  <div key={libraryKey} className="relative flex min-h-0 min-w-0 flex-1" style={{ gap: 'var(--tc-column-gap)' }}>
                    {/* 正文和续接输入框按会话一起卸载，不能给两个同级节点用相同的 key。 */}
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                      data-tc-column={localChatKey ? 'chat' : undefined}
                      ref={node => { if (node) node.inert = libraryBrowserOpen && (drawerWorkspace || libraryFocused); }}>
                      <LibraryDetail
                        localChat={localChatKey ? {
                          agent: local.choice ? currentAgent : undefined,
                          cwd: local.choice?.cwd,
                          onCwdChange: local.choice ? cwd => local.change({ cwd }) : undefined,
                          onOpenSession: openWorkSession,
                        } : undefined}
                        convKey={libraryKey}
                        updatedConversation={libraryChange.change?.conversation ?? undefined}
                        onRestore={chatArchiveKey && !local.choice ? () => void changeLibraryConversation(chatArchiveKey, { archived: false }) : undefined}
                        getAgent={registry.getAgent}
                        onBack={chatArchiveKey && returnMemoryView ? closeChatArchive : compact ? (isKnowledgeSearch ? () => openKnowledgeResult(null) : closeChatArchive) : undefined}
                        backLabel={chatArchiveKey && returnMemoryView ? t('chat.actions.backMemory') : isKnowledgeSearch ? t('chat.actions.backSearch') : t('chat.actions.backChats')}
                        onOpenChat={handleSelectSession}
                        onOpenPaper={isKnowledgeSearch ? id => openKnowledgeResult(`paper:${id}`) : undefined}
                      />
                      {local.choice && !linkedChat && <LocalConversationComposer
                        choice={local.choice} agents={registry.agents} onPlan={plan => local.change({ plan })}
                        hidden={registry.hiddenAgents.some(item => item.id === local.choice?.agentId)}
                        restore={handleShowBuiltinAgent}
                        select={agentId => { setSelectedModel(''); local.change({ agentId }); }}
                        onSetup={openAgentDetail} onOpen={openLocalChat}
                        models={activeModels} selectedModel={selectedModel} modelSource={activeModelSource}
                        onModelChange={setSelectedModel} onSelectUnverified={handleProbeModel}
                        onSetModelEnabled={currentAgentId === 'qoder' ? setQoderModelEnabled : undefined}
                        configuredModels={agentModelSource.forAgent === currentAgentId ? configuredModels : []}
                        onRefreshModelList={() => {
                          forceModelRefresh.current = true;
                          setAgentModelSource(source => ({ ...source, loading: true }));
                          setModelsEpoch(epoch => epoch + 1);
                          if (usesPlatformModels) void fetchModels(true);
                        }} />}
                      {local.error && <div className="flex items-center justify-center gap-2 p-3 text-secondary" role="alert">
                        {local.error}<button type="button" className="tc-btn-secondary" onClick={local.retry}>{t('chat.history.retry')}</button>
                      </div>}
                    </div>
                    {libraryBrowserOpen && drawerWorkspace && !libraryFocused && (
                      <div className="absolute inset-0 z-20 bg-[var(--tc-scrim)]" aria-hidden="true"
                        onClick={() => setLibraryBrowser(undefined)} />
                    )}
                    {libraryBrowserOpen && <WorkspacePanel browserOnly sessionId={libraryKey} drawer={drawerWorkspace}
                      focused={libraryFocused} onToggleFocus={() => setFocusedWorkspaceSession(libraryFocused ? null : libraryKey)}
                      onClose={() => { setLibraryBrowser(undefined); setFocusedWorkspaceSession(null); }} />}
                  </div>
                ) : nav === 'memory' ? (
                  /* 阅读本应用记忆和 ChatMem 项目记忆。 */
                  <MemoryDetail
                    selection={memorySelected ?? DEFAULT_MEMORY_VIEW}
                    onSelect={openMemoryView}
                    onOpenConversation={key => {
                      if (key === ASSISTANT_MEMORY_SOURCE) handleSelectSession(ASSISTANT_SESSION_ID);
                      else handleSelectChatArchive(key);
                    }}
                    onOpenProjectHistory={project => {
                      navigate(`/?${new URLSearchParams({ project })}`);
                    }}
                    onBack={compact ? () => navigate('/memory', { replace: true }) : undefined}
                  />
                ) : nav === 'insights' ? (
                  <InsightsDetail agents={registry.agents} />
                ) : nav === 'extensions' ? (
                  <>
                    <div className={selectedExt ? 'hidden' : 'flex min-h-0 min-w-0 flex-1'}>
                      <ExtensionPanel
                        detailOpen={!!selectedExt}
                        agents={registry.agents}
                        targets={ext.targets}
                        items={ext.items}
                        stats={ext.stats}
                        loading={ext.loading}
                        importing={ext.importing}
                        error={ext.error}
                        onSelect={handleSelectExtension}
                        onImport={() => void handleImportExtensions()}
                        onRefresh={() => void reloadExtList()}
                        onToggleEnabled={(kind, name, enabled) => void toggleExtEnabled(kind, name, enabled)}
                        onToggleKindEnabled={(kind, enabled) => void toggleExtKindEnabled(kind, enabled)}
                        onHandoffToAssistant={handleHandoffToAssistant}
                      />
                    </div>
                    {selectedExt && (
                      <ExtensionDetail
                        item={extDetail.item}
                        targets={extDetail.targets}
                        allTargets={ext.targets}
                        matrixStates={ext.matrixStates}
                        agents={registry.agents}
                        loading={extDetail.loading}
                        error={extDetail.error}
                        hasItems={ext.items.length > 0}
                        onReload={() => void reloadExtDetail()}
                        onBack={handleBackToExtensions}
                        onSaved={() => void reloadExtList()}
                        onDeleted={() => {
                          setSelectedExt(null);
                          navigate('/extensions', { replace: true });
                        }}
                        onDelete={handleDeleteExtension}
                      />
                    )}
                  </>
                ) : detailAgent ? (
                  <AgentDetailPanel
                    agent={detailAgent}
                    onBack={setupDraft ? returnToDraft : closeAgentDetail}
                    onStartChat={id => setupDraft?.agentId === id ? returnToDraft() : handleStartFreshChat(id)}
                    onStartConnectedAgent={agent => {
                      if (setupDraft?.agentId !== agent.id) return handleStartConnectedAgent(agent);
                      registry.rememberAgent(agent);
                      returnToDraft();
                    }}
                    // 同族的 Agent 可以直接跳转到各自的资料页。
                    onSelectAgent={openAgentDetail}
                    personalAccountAgent={detailAgent.id === 'gemini' ? registry.getAgent('antigravity') : undefined}
                    setupFocus={detailSetup}
                    onReprobe={handleProbeAgent}
                    onOpenCredential={handleOpenCredential}
                    onDeleteCustom={handleDeleteCustomAgent}
                    onHideBuiltin={handleHideBuiltinAgent}
                    onAvatarChanged={registry.load}
                    onRequestRefresh={registry.load}
                    recentSessions={detailRecentSessions}
                    onOpenSession={sessionId => handleSelectSession(sessionId)}
                  />
                ) : currentSession?.archivedAt ? (
                  <ArchivedConversation session={currentSession} messagesLoaded={isMessagesLoaded(currentSession.id)}
                    messagesFailed={messageLoadFailures.has(currentSession.id)}
                    onRetryMessages={() => loadSessionMessages(currentSession.id, true)}
                    getAgent={registry.getAgent} onRestore={() => void handleArchiveSession(currentSession.id, false)}
                    onBack={compact ? handleBackToList : undefined} />
                ) : currentSession ? (
                  /* A103：gap 让「聊天列 / 工作区」之间留缝；两块各自圆角，
                     缝里露出的是外层画布（内容面白）。
                     min-w-0 不可省 —— 长标题/长行文本会把 flex 子项顶宽，
                     聊天列不会收缩，面板会被挤出视口。 */
                  <div className="relative flex min-h-0 min-w-0 flex-1 flex-row" style={{ gap: 'var(--tc-column-gap)' }}>
                    {/* 聊天列。单独套一层而不是让 header/ChatPage 直接当 main 的子节点：
                        右侧工作区面板要作为**兄弟列**并排，横向容器必须在这一层。 */}
                    <div
                      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                      data-tc-column="chat"
                      ref={chatPaneRef}
                    >
                      {/*
                        群聊用自己的头部（成员堆叠 + 编排模式），由 ChatPage 内部渲染；
                        一对一才用 ChatHeader。两套头部都基于同一个 PanelHeader，
                        规格统一，差别只在往槽位里填什么。
                      */}
                      <GuestNotice sessionId={currentSession.id} />
                      {isAssistantChat(currentSession.id)
                        ? <AssistantTaskTree key={currentSession.id} sessionId={currentSession.id} upsertGroupMessage={upsertGroupMessage} openRequest={taskRequest} onLibrary={handleSelectChatArchive}
                            messages={currentSession.messages} onDraft={(text, session = currentSession.id) => {
                              insertQuote(session, text);
                              if (session !== currentSession.id) void openWorkSession(session);
                            }}
                            renderHeader={renderChatHeader} inbox={workInbox} onInbox={() => navigate('/attention')}
                            onOpenSession={openWorkSession} onRefresh={fetchSessions} refreshMessages={loadSessionMessages} />
                        : renderChatHeader()}
                      <ParentLink hub={childHub} id={currentSession.id} go={openWorkSession}/>
                      {sharedDirectory && <div role="status" className="tc-chat-column flex items-center gap-2 px-4 py-1 text-caption"
                        data-shared-directory>
                        <span className="min-w-0 flex-1">另一个会话正在此目录执行任务。并行改动可能相互覆盖。</span>
                        {createWorktree && <button type="button" className="tc-btn-secondary shrink-0"
                          onClick={createWorktree}>新建独立工作树</button>}
                      </div>}
                      {projectTaskId && returnProjectId && <ProjectTaskSwitcher key={returnProjectId}
                        projectId={returnProjectId} taskId={projectTaskId}
                        onBack={backToProjectSessions}
                        onSelect={(sessionId, taskId) => void openTaskWorkspace(returnProjectId, sessionId, taskId)} />}
                      {!isAssistantChat(currentSession.id) && forwardLinks}
                      <ChatPage
                        activeRuns={activeRuns}
                        assistantDisplayName={personalAssistant?.title}
                        assistantDelegates={isAssistantChat(currentSession.id) && !childHub.offline ? assistantPresence.delegates : undefined}
                        currentSession={currentSession}
                        groupDetailsAction={detailsAction}
                        groupSettings={groupSettings}
                        onGroupSettings={writable?.kind === 'group' ? handleGroupSettings : undefined}
                        closeGroupSettings={closeGroupSettings}
                        onGroupHome={groupBrowserAvailable ? openGroupHome : undefined}
                        currentSessionId={currentSessionId}
                        messagesLoaded={isMessagesLoaded(currentSession.id)}
                        messagesFailed={messageLoadFailures.has(currentSession.id)}
                        models={activeModels}
                        modelSource={activeModelSource}
                        onSetModelEnabled={currentAgentId === 'qoder' ? setQoderModelEnabled : undefined}
                        configuredModels={agentModelSource.forAgent === currentAgentId ? configuredModels : []}
                        // A151 / P2：「未验证」模型被点中时先标定一次
                        onProbeModel={handleProbeModel}
                        selectedModel={selectedModel}
                        currentAgent={currentAgent}
                        onOpenCredential={handleOpenCredential}
                        onAuthRecovered={handleAuthRecovered}
                        getAgent={registry.getAgent}
                        allAgents={registry.agents}
                        upsertGroupMessage={upsertGroupMessage}
                        refreshMessages={loadSessionMessages}
                        isLoading={isLoading}
                        inputValue={inputValue}
                        composerDrafts={composerDrafts.current}
                        permissionMode={permissionMode}
                        onSendMessage={sendMessage}
                        onStop={handleStop}
                        onPause={canPause ? handlePause : undefined}
                        pausing={pausing}
                        onInputChange={setInputValue}
                        clearInputIfUnchanged={clearInputIfUnchanged}
                        onModelChange={updateCurrentSessionModel}
                        modelSwitching={modelSwitchSession === currentSession.id}
                        onRefreshModelList={() => {
                          forceModelRefresh.current = true;
                          setAgentModelSource(source => ({ ...source, loading: true }));
                          setModelsEpoch(epoch => epoch + 1);
                          if (usesPlatformModels) void fetchModels(true);
                        }}
                        onPermissionModeChange={setPermissionMode}
                        onOrchestrationChange={handleOrchestrationChange}
                        groupAssistant={groupAssistant}
                        onGroupReplyOwnerChange={handleGroupReplyOwnerChange}
                        onInviteSync={(id, agentIds, orchestration) =>
                          updateSession(id, { kind: 'group', agentId: undefined, agentIds, orchestration,
                            ...(currentSession.kind === 'group' ? {} : {
                              scenarioId: undefined, systemPrompt: undefined, model: '', reasoningEffort: undefined,
                            }),
                          })
                        }
                        onMembersChange={handleMembersChange}
                        onRenameGroup={handleRenameGroup}
                        onSaveGroupMemory={text => handleSaveGroupMemory(currentSession.id, text)}
                        onSaveGroupCwd={cwd => setSessionCwd(currentSession.id, cwd)}
                        onPullRequestFeedback={handlePrFeedback}
                        requestedReview={requestedReview?.sessionId === currentSession.id ? requestedReview : undefined}
                        onResearchMemoryChange={groupMemory => updateSession(currentSession.id, { groupMemory })}
                        onOpenGroupSchedules={(id, title) => setScheduleTarget({ id, title, kind: 'group' })}
                        // A62：改当前会话的思考强度档位（useSessions 里 PATCH 落库）
                        onReasoningEffortChange={setSessionReasoningEffort}
                        onClearMessages={clearSessionMessages}
                        onBack={compact ? handleBackToList : undefined}
                        // A33：消息底部操作行的「重新生成」「分支」。
                        // 群聊不让用：一条消息里多个作者，重跑该找谁的上下文、
                        // 分支该切到哪都说不清（如实隐藏而不是给个含糊的动作）。
                        onRegenerate={!(currentSession?.kind === 'group') ? regenerate : undefined}
                        onBranch={!(currentSession?.kind === 'group') ? handleBranch : undefined}
                        onForward={currentSession.messages.length ? message => setForwardSource({ id: currentSession.id, messageId: message.id }) : undefined}
                        onRebindAgent={handleRebindAgent}
                        draftSetup={draftSetup}
                        agentSwitching={agentSwitchSession === currentSession.id}
                        agentSwitchBusy={activeSessionIds.includes(currentSession.id)}
                        // A207 补充（方案 C）：悬空回合只有一条流内状态行，
                        // 决策与全文在「查看处理」弹层里（见 ResumeNotice）。
                        // 只在这个确认所属的会话里显示：切到别的会话不该挂着它。
                        resumeConfirm={
                          resumePrompt && resumePrompt.sessionId === currentSession.id
                            ? resumePrompt.info
                            : null
                        }
                        onResolveResume={choice => void resolveResumeConfirm(choice)}
                      />
                    </div>

                    {/* A77：工作区面板（右侧兄弟列）。
                        C2：窄窗时它不是一列，而是浮在聊天列上方的抽屉 ——
                        先铺一层遮罩（点它即关闭），再把面板抬到 z-30。 */}
                    {rightWorkspaceVisible && drawerWorkspace && !workspaceFocused && (
                      <div
                        className="absolute inset-0 z-20"
                        data-workspace-scrim
                        style={{ backgroundColor: 'var(--tc-scrim)' }}
                        aria-hidden="true"
                        onClick={closeWorkspace}
                      />
                    )}
                    {rightWorkspaceVisible && (
                      <WorkspacePanel
                        key={currentSession.id + ':' + (currentSession.cwd ?? '')}
                        browserOnly={groupWorkspaceOpen}
                        onHome={groupBrowserAvailable ? openGroupHome : undefined}
                        canvasPicker={pickingCanvas}
                        onSwitchCanvas={pickingCanvas || !jimeng.length ? undefined : () => setCanvasPicker({id:currentSession.id,resume:false})}
                        startPage={pickingCanvas ? (
                          <JimengCanvas key={jimeng.join(',')+':'+canvasPicker.resume} session={currentSession.id} agents={jimeng} resume={canvasPicker.resume}
                            readOnly={currentSession.permissionMode === 'plan'} />
                        ) : activeGroupPane?.view === 'home' && (
                          <GroupSidebarStart session={currentSession}
                            onCanvas={jimeng.length ? openCanvas : undefined}
                            onBrowser={() => setGroupPane({ id: currentSession.id, view: 'browser' })}
                            onSettings={handleGroupSettings}
                            onTerminal={() => {
                              hideWorkspace();
                              if (!terminalOpen) toggleTerminal();
                            }}
                            onMessage={id => {
                              hideWorkspace();
                              navigate({ pathname: '/chat/' + encodeURIComponent(currentSession.id), search: location.search,
                                hash: '#msg-' + encodeURIComponent(id) }, { replace: true });
                            }} />
                        )}
                        requestedFile={!groupWorkspaceOpen && requestedFile?.id === currentSession.id && requestedFile.cwd === currentSession.cwd ? requestedFile.file : undefined}
                        onFileOpened={() => setRequestedFile(undefined)}
                        requestGit={!groupWorkspaceOpen && gitTarget === currentSession.id}
                        onGitOpened={() => setGitTarget(undefined)}
                        onCreateWorktree={createWorktree}
                        onPullRequestFeedback={handlePrFeedback}
                        requestedReview={!groupWorkspaceOpen && requestedReview?.sessionId === currentSession.id ? requestedReview : undefined}
                        sessionId={currentSession.id}
                        cwd={groupWorkspaceOpen ? undefined : currentSession.cwd}
                        projectTaskId={projectTaskId}
                        taskRunning={activeSessionIds.includes(currentSession.id)}
                        drawer={drawerWorkspace}
                        focused={workspaceFocused}
                        onToggleFocus={() => setFocusedWorkspaceSession(workspaceFocused ? null : currentSession.id)}
                        onClose={closeWorkspace}
                        onSendFeedback={groupWorkspaceOpen ? undefined : async prompt => {
                          if (workspaceFocused) setFocusedWorkspaceSession(null);
                          else if (drawerWorkspace) closeWorkspace();
                          return await sendMessage(prompt);
                        }}
                        onInsertFeedback={writable?.id !== currentSession.id ? undefined : prompt => {
                          appendDraftToSession(currentSession.id, prompt);
                          if (workspaceFocused) setFocusedWorkspaceSession(null);
                          else if (drawerWorkspace) closeWorkspace();
                        }}
                      />
                    )}
                  </div>
                ) : (
                  <MainEmptyState
                    onGoContacts={() => handleNavigate('contacts')}
                    firstAction={firstAction}
                    nav={nav}
                    contactsNoMatch={contactsNoMatch}
                    onClearContactsSearch={() => setContactsKeyword('')}
                  />
                )}
                {terminalOpen && writable?.cwd && !detailAgent && (
                  <TerminalDrawer key={writable.id + ':' + writable.cwd} sessionId={writable.id} cwd={writable.cwd}
                    onInsert={text => insertQuote(writable.id, text)} />
                )}
              </main>
          ) : null}
        </>
        {kbDialog && kbOpen && (
          <FeatureDialog
            key={`${kbDialog.sessionId}:${kbDialog.trace?.messageId ?? ''}:${kbDialog.citationId ?? ''}`}
            title={t('chat.kb.trace')}
            width={560}
            anchor="data-kb-references-dialog"
            onClose={closeKnowledge}
          >
            <div className="clab-feature-body kb-references-dialog">
              <KbReferences
                sessionId={kbDialog.sessionId ?? ''}
                trace={kbTrace}
                request={kbDialog}
                onOpenConversation={(targetSessionId, messageId) => {
                  closeKnowledge();
                  handleSelectSession(targetSessionId, undefined, undefined, messageId);
                }}
              />
            </div>
          </FeatureDialog>
        )}

        {/* 设置弹窗（A37）。
            · 定位在标题栏**下方**（父级是标题栏之外的那一行），所以三个
              窗口按钮和拖动区仍然可用 —— 全屏 fixed 会把它们盖住。
            · 遮罩点击 = 关闭（次要出口），右上角 × 是主出口（Esc 也行）。
            · 尺寸用 min() 夹住：窗口再大也不会把弹窗撑成第二块全屏页面。 */}
        {scheduleTarget && <ScheduleManager sessions={sessions} onOpenSession={openWorkSession}
          scope={scheduleTarget} onClose={() => setScheduleTarget(null)} />}
        {isSettingsPage && (
          <div
            className="absolute inset-0 z-40 flex items-center justify-center p-3 sm:p-6"
            data-settings-modal
          >
            <div
              className="absolute inset-0"
              /* A115 续：遮罩换到 --tc-mask-soft。设置弹窗现在是半透明玻璃
                 （.tc-dialog），再压 38% 的黑会让整块比周围暗一圈，
                 立体感反而没了 —— 与 A115 给 workflow-dialog 换遮罩同因。 */
              style={{ backgroundColor: 'var(--tc-mask-soft)' }}
              onClick={handleCloseSettings}
              data-settings-backdrop
            />
            {/* 尺寸：`min()` 夹住 —— 窄窗口时铺满可用宽度，宽窗口时收在 900px。
                反馈「宽度太大、与整体不协调」：1080 在 1080 的窗口里几乎
                等于第二块全屏页面；900 之后两侧能看见遮罩与背后的会话，
                「浮层」这层语义才成立。 */}
            <div
              /* A115 续：改挂 .tc-dialog —— 与其余六个业务弹窗同一套
                 「玻璃 + 四层立体影 + 两条厚度边」。改之前这里是内联
                 实色底 + 1px 10% 墨描边 + --shadow-float 两段影：
                 整个应用里最后一块「旧语言」的面，而它恰恰是用户最常
                 打开的一块。⚠️ 内联的 backgroundColor / border / boxShadow
                 必须一并删掉 —— 内联优先级高于 class，留着任何一个都会
                 把玻璃底盖回实色，那种失效没有报错，只是「看起来没变」。
                 A130（定稿）：弹窗固定在窗口内、不许拖动。A120 接的
                 拖拽已摘 —— DOM 浮层出不了视口，拖到边上只会被裁成半截文字。 */
              /* A138（反馈）：**高度固定，不再跟内容走**。
                 原来是 `h-auto max-h-[…]`，于是切换分区时整块弹窗在 419 ~ 700px
                 之间弹跳（实测极差 281px：「我的资料 / 权限门禁 / 外观 / 模型清单 /
                 助手人设」都是 419，「记忆 / 关于与隐私」顶到 700）。用户的原话是
                 「每打开一个设置页的选项，窗口大小都会重新变化」。
                 设置浮层是**同一块面板换内容**，不是每次开一个新窗口 ——
                 外框跟着内容伸缩，读起来就像每次都重新开了一个窗口。
                 固定后高度恒定：内容多的分区自己滚（滚动容器本来就有
                 `overflow-y-auto` + `.tc-scroll-fade`），少的分区下方留白。
                 ⚠️ 别再改回 `h-auto`，那是这个问题的直接成因。
                 `100%` 相对的是 `absolute inset-0` 那一层（高度确定），
                 所以窗口矮时自动退成「铺满可用高度」，不会顶出视口。 */
              className="tc-dialog relative flex h-[min(700px,100%)] w-[min(900px,100%)] overflow-hidden rounded-2xl [&_header]:select-none"
              role="dialog" aria-modal="true" aria-label={t('settings.title')}
              data-settings-panel
            >
              <SettingsPage
                sessions={sessions}
                archivedChats={renderConversationList(true)}
                scheduleSettings={<ScheduleManager sessions={sessions} onOpenSession={openWorkSession}
                  scope="settings" onClose={handleCloseSettings} />}
                registeredAgents={registry.agents}
                hiddenAgents={registry.hiddenAgents}
                onViewAgent={openAgentDetail}
                currentSessionId={currentSession?.isLocal ? undefined : currentSession?.id}
                themePreference={preference}
                onThemePreferenceChange={setPreference}
                onStartAgentChat={handleStartConnectedAgent}
                onCredentialsSaved={() => {
                  void registry.load();
                  // #16：别只刷名册 —— 平台模型清单与当前 Agent 清单都要重拉。
                  // 统一走事件总线（useModels 与上面的 modelsEpoch effect 各订阅一次），
                  // 不再直接调 onModelsRefreshed，避免同一动作打两轮 /api/models。
                  emitCredentialsChanged();
                }}
                onModelsRefreshed={() => {
                  // 两条来源都要重取：SDK 类走 useModels 那份，其余走下面那个 effect
                  setModelsEpoch(v => v + 1);
                  void fetchModels();
                }}
                onClose={handleCloseSettings}
              />
            </div>
          </div>
        )}

        {/* 审批卡已内嵌进消息流（2026-11-18，ui-review P-1）：不再在 App 层挂
            浮层。数据源仍是全局 permissionStore，挂载点见 ChatMessages 里的
            PermissionDock；切走的会话由列表角标与「等待授权」预览提醒。 */}
      </div>
    </div>
    </AssistantHandoffContext.Provider>
  );
}

/** 未选中会话时的空态 */
function MainEmptyState({
  onGoContacts,
  firstAction,
  nav,
  contactsNoMatch,
  onClearContactsSearch,
}: {
  onGoContacts: () => void;
  firstAction?: FirstTaskAction;
  nav: NavKey;
  contactsNoMatch?: boolean;
  onClearContactsSearch?: () => void;
}) {
  if (nav === 'contacts') {
    if (contactsNoMatch) {
      return (
        <div className="flex min-w-0 flex-1 items-center justify-center">
          <EmptyState
            icon={Search}
            title={t('contacts.noMatchAgents')}
            description={t('contacts.noMatchRightDesc')}
            action={t('contacts.clearSearch')}
            onAction={onClearContactsSearch}
          />
        </div>
      );
    }
    return (
      <div className="flex min-w-0 flex-1 items-center justify-center" data-contacts-empty>
        <EmptyState
          icon={IdCard}
          title={t('contacts.emptyRightTitle')}
          description={t('contacts.emptyRightDesc')}
        />
      </div>
    );
  }
  return (
    <div className="tc-empty-stage flex flex-1 flex-col items-center justify-center px-4 text-center sm:px-8">
      <ClabCrabOutline />
      <h3 className="tc-empty-title" style={{ color: 'var(--td-text-color-primary)' }}>
        {firstAction ? t('chat.new.subtitle') : '选择一个会话，或发起新会话'}
      </h3>
      <div className="mt-6 flex max-w-full flex-wrap justify-center gap-2">
        {firstAction && <button type="button" className="tc-btn-brand max-w-full"
          data-first-task onClick={firstAction.run}><span className="truncate">{firstAction.label}</span></button>}
        <button type="button" onClick={onGoContacts} className={firstAction ? 'tc-btn-secondary' : 'tc-btn-brand'}>
          {t('chat.first.contacts')}
        </button>
      </div>
    </div>
  );
}

export default App;
