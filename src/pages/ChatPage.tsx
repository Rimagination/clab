import { useState, useRef, useLayoutEffect, useCallback, useMemo, useEffect, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { MessagePlugin } from 'tdesign-react';
import { readDraftFiles, readTurnDraft, writeTurnDraft } from '../draftStorage';
import { setFailureSkipped, useSkippedFailures } from '../hooks/useSkippedFailures';
import { lastTurn, retryNeedsReview, type TurnEdit } from '../../shared/failed-turn';
/*
 * 注意：chat 组件库的样式**不在这里引**，统一放在 main.tsx。
 * 在这里引会让 TDesign 的 :root 变量随懒加载后注入，把首屏的品牌色盖掉。
 */
import {
  Model,
  Session,
  Message,
  PermissionMode,
  RegisteredAgent,
  OrchestrationMode,
  AgentModelSource,
  CliConfiguredModel,
} from '../types';
import { NewChatControls } from '../components/NewChatControls';
import type { FirstTaskAction } from '../firstTask';
import { blocksPermissionMode, isModeGap, supportLimitation } from '../scenarios';
import { parseChatInvite } from '../../shared/chat-invite';
import { groupMentionName, groupReplyTargets, toggleGroupMention, type GroupReplyTarget } from '../../shared/group-addressing';
import { ContextMenu } from '../components/ContextMenu';
import { groupReplyOwnerOf, usesGroupReplyOwner } from '../../shared/group-reply-owner';
import { ChatMessages, GroupStartupStatus } from '../components/ChatMessages';
import { RunWatch } from '../components/RunWatch';
import { ConversationTurnRail, JumpToLatest } from '../components/ConversationTurnRail';
import { ConversationNavigator } from '../components/ConversationNavigator';
import { SCROLL_UNSTICK_GAP, useChatBottomPin } from '../hooks/useChatBottomPin';
import { DetailEmptyState } from '../components/DetailEmptyState';
import { CompactButton } from '../components/CompactButton';
import { PanelHeader } from '../components/PanelHeader';
import { ChatInput, type ComposerDraftExtras } from '../components/ChatInput';
import { useChatFollowups } from '../hooks/useChatFollowups';
import { queuedContent } from '../components/ComposerAttachments';
import { api } from '../api';
import type { ChatFollowup } from '../../shared/chat-followups';
import { ResearchQueueBar, ResearchQuestion } from '../components/ResearchQueueBar';
import { ResearchAssignmentPreview } from '../components/ResearchAssignmentPreview';
import { GroupCollaborationPanel } from '../components/GroupCollaborationPanel';
import { GroupCollaborationMode } from '../components/GroupCollaborationMode';
import { GroupVerification } from '../components/GroupModePicker';
import { GroupAnnouncement } from '../components/GroupAnnouncement';
import { TeamLimits } from '../components/TeamLimits';
import { TeamMemory } from '../components/TeamMemory';
import { TeamSpace } from '../components/TeamSpace';
import { GroupDefaultModels, useGroupDefaultModels } from '../components/GroupDefaultModels';
import { TeamBlueprints } from '../components/TeamBlueprints';
import { GroupWorkflowSetting } from '../components/WorkflowDialog';
import { useResearchQueue } from '../hooks/useResearchQueue';
import { GroupChatHeader } from '../components/GroupChatHeader';
import { ASSISTANT_SESSION_ID, isAssistantChat, isAssistantTopic } from '../../shared/assistant-session';
import { AssistantDelegates, type AssistantPresence } from '../components/AssistantPresence';
import { useSyncExternalStore } from 'react';
import { handoffSequence, peekAssistantHandoff, subscribeHandoffs, takeAssistantHandoff } from '../assistant-handoff';
import { GroupSettingsPanel, type GroupSettingsTarget } from '../components/GroupSettingsPanel';
import { GroupReplyOwnerSelect, type GroupAssistantBinding } from '../components/GroupReplyOwnerSelect';
import { GroupWorkSettings } from '../components/GroupWorkSettings';
import { groupModeChoices, isGroupReviewMode, isOrdinaryGroupMode, usesGroupModelDefaults } from '../../shared/orchestration';
import { GroupAssignmentsSetting } from '../components/GroupAssignmentsSetting';
import { BlackboardBar } from '../components/BlackboardBar';
import { TeamRecoveryNotice } from '../components/TeamRecoveryNotice';
import { WorktreeReview } from '../components/WorktreeReview';
import { AgentDetailModal } from '../components/AgentDetailModal';
import { PermissionGapNotice } from '../components/PermissionGapNotice';
import { DanglingNotice } from '../components/DanglingNotice';
import { SessionHistoryError } from '../components/SessionHistoryError';
import { ResumeNotice } from '../components/ResumeNotice';
import { useGroupChat } from '../hooks/useGroupChat';
import type { DanglingConfirmInfo } from '../hooks/useChat';
// A115：群头像（群设置里换的，存在 sessionFlags）
import { useGroupAvatar, useGroupAvatarImage } from '../sessionFlags';
import { useTranslation, type MessageKey } from '../i18n';

export function ArchivedConversation({ session, messagesLoaded, messagesFailed, onRetryMessages, getAgent, onRestore, onBack }: {
  session: Session;
  messagesLoaded: boolean;
  messagesFailed: boolean;
  onRetryMessages: () => Promise<unknown>;
  getAgent: (id: string | undefined) => RegisteredAgent | undefined;
  onRestore: () => void;
  onBack?: () => void;
}) {
  const { t } = useTranslation();
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { hash } = useLocation();
  useLayoutEffect(() => {
    if (!messagesLoaded || !hash.startsWith('#msg-')) return;
    try {
      const message = document.getElementById(decodeURIComponent(hash.slice(1)));
      if (message && scrollRef.current?.contains(message)) message.scrollIntoView({ block: 'center' });
    } catch { /* Ignore malformed deep links. */ }
  }, [hash, messagesLoaded, session.id]);
  return (
    <section data-archived-conversation className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--tc-column-radius)] bg-[var(--tc-surface-content)]">
      <PanelHeader title={session.title} compact surface="content" onBack={onBack}
        badge={<span className="text-caption text-[var(--td-text-color-secondary)]">{t('chat.archive.badge')}</span>}
        actions={<button type="button" className="tc-btn-secondary" onClick={onRestore}>{t('chat.actions.restore')}</button>} />
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} data-conversation-scroll className="h-full overflow-y-auto overflow-x-hidden p-6 [overflow-anchor:none]">
          {messagesFailed && <SessionHistoryError key={session.id} onRetry={onRetryMessages} />}
          {!messagesLoaded && !messagesFailed ? <MessagesSkeleton /> : session.messages.length ? (
            <ChatMessages historyOrigin="start" messages={session.messages} switches={session.switches} models={[]} messagesEndRef={messagesEndRef}
              getAgent={getAgent} agent={getAgent(session.agentId)}
              groupMode={session.kind === 'group'} researchMode={session.orchestration === 'research'}
              sessionTitle={session.title} />
          ) : !messagesFailed && <p className="text-body text-[var(--td-text-color-secondary)]">{t('chat.archive.empty')}</p>}
        </div>
        {messagesLoaded && !messagesFailed && <ConversationTurnRail key={session.id} messages={session.messages} scrollRef={scrollRef} />}
      </div>
    </section>
  );
}

/** 权限模式词在提示里也要跟着界面语言走；判定仍用 `PermissionMode` 原值 */
const PERMISSION_MODE_TEXT: Record<PermissionMode, MessageKey> = {
  'default': 'chat.permission.default',
  'acceptEdits': 'chat.permission.acceptEdits',
  'plan': 'chat.permission.plan',
  'bypassPermissions': 'chat.permission.bypass',
};

/**
 * 在（可能嵌套的）shadow root 里找输入框的 `textarea`。
 *
 * 输入区的真实层级是
 *   `t-chat-sender` → #shadow-root → `t-textarea` → #shadow-root → `textarea`
 * 所以只钻一层是找不到的，必须逐层递归。同一个 shadow 里还有两个
 * `input[type=file]`（附件选择器），这里**只认 textarea**，避免焦点落到
 * 隐藏的文件框上。
 */
function findComposerTextarea(root: Element | ShadowRoot | null): HTMLTextAreaElement | null {
  if (!root) return null;
  // ⚠️ 传进来的是宿主元素时要**先进入它的 shadowRoot**：`host.querySelectorAll('*')`
  // 只搜 light DOM，而 t-chat-sender / t-textarea 的 light DOM 都是空的。
  const scope: ParentNode = root instanceof Element && root.shadowRoot ? root.shadowRoot : root;
  const direct = scope.querySelector('textarea');
  if (direct) return direct as HTMLTextAreaElement;
  for (const el of scope.querySelectorAll('*')) {
    const sr = (el as HTMLElement).shadowRoot;
    if (!sr) continue;
    const found = findComposerTextarea(sr);
    if (found) return found;
  }
  return null;
}

interface ChatPageProps {
  currentSession: Session | undefined;
  groupDetailsAction?: ReactNode;
  groupSettings?: { view: GroupSettingsTarget };
  onGroupSettings?: (target: GroupSettingsTarget) => void;
  onGroupHome?: () => void;
  closeGroupSettings: () => void;
  models: Model[];
  /**
   * 模型清单的来源与可切换性（A151）。不传按「可选」处理 ——
   * 只有 zcode 那条只读清单会传 `selectable: false`。
   */
  modelSource?: AgentModelSource;
  onSetModelEnabled?: (modelId: string, enabled: boolean) => Promise<void>;
  /**
   * 「本机 CLI 配置里写过的模型名」（自动发现并可选）。
   * 由 App 按 agentIds 过滤后透传，继续交给 ChatInput → ModelSelectPopup
   * 单独成一组、标「未验证」。不传 = 没有这一组。
   */
  configuredModels?: CliConfiguredModel[];
  /**
   * 标定一个「未验证」模型（A151 / P2）。
   *
   * 只有 qoder 家族会用到：官方清单里那些 CLI 没列出来的模型，点之前
   * 得先真跑一次看 CLI 认不认。不传 = 未验证也可直接选（老调用点）。
   */
  onProbeModel?: (modelId: string) => Promise<{ ok: boolean; message?: string }>;
  selectedModel: string;
  /** 当前会话绑定的 Agent（用于消息流里的官方头像） */
  currentAgent?: RegisteredAgent;
  onOpenCredential?: (agentId: string) => void;
  onAuthRecovered?: (agentId: string) => void;
  /** 按 id 反查注册表条目；群聊消息流里每个气泡各查自己的作者 */
  getAgent: (id: string) => RegisteredAgent | undefined;
  /**
   * 注册表里的全部 Agent。
   *
   * 群成员栏的「邀请成员」要用它算出「谁还没进群」—— 只有 members 的话
   * 面板就只能删人、永远加不回来。
   */
  allAgents: RegisteredAgent[];
  assistantDisplayName?: string;
  assistantDelegates?: AssistantPresence['delegates'];
  /** 当前会话 id（群聊 hook 需要） */
  activeRuns?: import('../hooks/useBackgroundTasks').BackgroundTask[];
  currentSessionId: string | null;
  /**
   * 这个会话的消息是否已经拉过一轮。
   *
   * 用来区分「真的没有消息」和「消息还在路上」—— 前者该显示新建对话页，
   * 后者只能显示骨架。判错的代价是一整屏闪烁（见下方 showNewChatView）。
   */
  messagesLoaded: boolean;
  messagesFailed: boolean;
  /** 追加/合并一条群聊消息 */
  upsertGroupMessage: (sessionId: string, message: Message, beforeId?: string, replaceTailId?: string) => void;
  refreshMessages: (sessionId: string, force: boolean) => Promise<unknown>;
  isLoading: boolean;
  inputValue: string;
  permissionMode: PermissionMode;
  onSendMessage: (message: string, newChatOptions?: NewChatOptions, onNavigate?: (path: string) => void) => void | Promise<boolean | void>;
  onStop: () => void;
  onPause?: () => Promise<string | null>;
  pausing: boolean;
  onInputChange: (value: string) => void;
  clearInputIfUnchanged: (value: string, restore?: string) => void;
  composerDrafts: Map<string, ComposerDraftExtras>;
  onModelChange: (modelId: string) => void;
  onRefreshModelList?: () => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
  /** 群聊：改编排模式（本地 + PATCH 后端） */
  onOrchestrationChange: (mode: OrchestrationMode, autoReview?: boolean) => Promise<boolean>;
  groupAssistant?: GroupAssistantBinding;
  onGroupReplyOwnerChange: (id: string, owner: string) => Promise<void>;
  onInviteSync: (sessionId: string, members: string[], mode: OrchestrationMode) => void;
  onSaveGroupMemory: (text: string) => Promise<void>;
  onSaveGroupCwd: (cwd: string) => Promise<void>;
  onPullRequestFeedback?: (id: string, note: string) => Promise<void>;
  requestedReview?: { workspaceId?: string; number: number; repository: string };
  onResearchMemoryChange: (text: string) => void;
  /** 群聊：改成员（本地 + PATCH 后端） */
  onMembersChange: (agentIds: string[]) => void;
  /** 群聊：改群名（本地 + PATCH 后端；本地空壳群只改内存） */
  onRenameGroup: (title: string) => void;
  /** 群设置：管理定时任务 */
  onOpenGroupSchedules: (id: string, title: string) => void;
  /**
   * A62：改某个会话的思考强度档位（本地 + PATCH 后端）。
   * 两个参数而不是一个：ChatPage 同时管着新对话与既有会话，
   * 调它的人要能说清「改哪个会话」。
   * 不传 = 输入框那颗下拉不渲染（调用方还没接上落库）。
   */
  onReasoningEffortChange?: (sessionId: string, value: string) => void;
  /** 群设置：清空聊天记录，返回删除条数（-1 = 失败） */
  onClearMessages: (sessionId: string) => Promise<number>;
  /** A33：重新生成这条回复（一对一；群聊不传，按钮随之隐藏） */
  onRegenerate?: (message: Message, action?: { freshNative?: boolean; retryConfirmed?: boolean }) => void;
  /** A33：从这条消息处分支出一个新会话（同上，群聊不传） */
  onBranch?: (message: Message) => void;
  onForward?: (message: Message) => void;
  /** 为当前单聊选择接下来回复的 Agent。 */
  onRebindAgent?: (agentId: string) => void;
  draftSetup?: FirstTaskAction;
  agentSwitching?: boolean;
  agentSwitchBusy?: boolean;
  modelSwitching?: boolean;
  /** 单栏（窄屏）模式下返回列表；宽屏不传 */
  onBack?: () => void;
  /**
   * A207 补充：待确认的「上一轮指令未完成」。
   *
   * 卡片长在消息流里（不是模态弹窗），用户能边看上下文边答；
   * 数据由 useChat 的 409 分支产出，答复经 onResolveResume 原样重发。
   */
  resumeConfirm?: DanglingConfirmInfo | null;
  onResolveResume?: (choice: 'continue' | 'fresh' | 'skip' | 'cancel') => void;
}

interface NewChatOptions {
  editTurn?: TurnEdit;
  /** 仅新建会话时使用。 */
  agentId?: string;
  cwd?: string;
  /** A62：新会话的思考强度档位（`''` = 用 CLI 默认） */
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
  /** P4：场景模板 id / 会话级 systemPrompt（可选，由场景入口预置） */
  scenarioId?: string;
  systemPrompt?: string;
  keepComposerDraft?: boolean;
  assistantHandoff?: boolean;
  resumePausedMessageId?: string;
  queueItemId?: string;
  continueQueue?: boolean;
  queueRun?: { runId: string; userId: string; messageId?: string; startedAt?: number };
  onAccepted?: () => void;
}


export function ChatPage({
  currentSession,
  groupDetailsAction,
  groupSettings,
  onGroupSettings,
  onGroupHome,
  closeGroupSettings,
  models,
  modelSource,
  onSetModelEnabled,
  configuredModels,
  onProbeModel,
  selectedModel,
  currentAgent,
  onOpenCredential,
  onAuthRecovered,
  getAgent,
  allAgents,
  assistantDelegates, assistantDisplayName,
  currentSessionId,
  activeRuns,
  messagesLoaded,
  messagesFailed,
  upsertGroupMessage,
  refreshMessages,
  isLoading,
  inputValue,
  permissionMode,
  onSendMessage,
  onStop,
  onPause,
  pausing,
  onInputChange,
  clearInputIfUnchanged,
  composerDrafts,
  onModelChange,
  onRefreshModelList,
  onPermissionModeChange,
  onOrchestrationChange,
  groupAssistant,
  onGroupReplyOwnerChange,
  onInviteSync,
  onSaveGroupMemory,
  onSaveGroupCwd,
  onPullRequestFeedback,
  requestedReview,
  onResearchMemoryChange,
  onMembersChange,
  onRenameGroup,
  onOpenGroupSchedules,
  onReasoningEffortChange,
  onClearMessages,
  onRegenerate,
  onBranch,
  onForward,
  onRebindAgent,
  draftSetup,
  agentSwitching = false,
  agentSwitchBusy = false,
  modelSwitching = false,
  onBack,
  resumeConfirm,
  onResolveResume,
}: ChatPageProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { sessionId: routeSessionId } = useParams();
  const { t } = useTranslation();
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  /**
   * 流式跟随状态（A1）。
   *
   * 用 ref 而不是 state 存「是否贴底」：`scroll` 事件里每帧都要读它，
   * 放进 state 会让滚动本身触发重渲染。只有「回到最新」按钮的显隐需要
   * 参与渲染，所以只有它用 state。
   *
   * ⚠️ `scroll` 回调只**判断**、不写 `scrollTop`。程序化贴底写在
   *    ResizeObserver 里；如果滚动回调也写，就会和用户自己的滚动互相
   *    推回去，形成自激振荡。
   */
  const stickToBottomRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const inputWrapRef = useRef<HTMLDivElement>(null);
  const [statusHost, setStatusHost] = useState<HTMLDivElement | null>(null);
  const openModelsRef = useRef<() => void>(null);

  /** 硬贴底：不走 smooth。流式期间每帧都在移动目标，平滑动画永远追不上。 */
  const pinToLatest = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, []);
  const leaveLatest = useCallback(() => {
    stickToBottomRef.current = false;
    setShowJumpToLatest(true);
  }, []);

  const lastScrollExtentRef = useRef(0);
  const handleScrollFollow = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const scrollExtent = container.scrollHeight - container.clientHeight;
    const gap = scrollExtent - container.scrollTop;
    // 回复或输入框增高时，可滚动距离会增加，继续跟随最新消息。
    const grew = scrollExtent - lastScrollExtentRef.current > 8;
    lastScrollExtentRef.current = scrollExtent;
    if (gap > SCROLL_UNSTICK_GAP && !grew) {
      if (stickToBottomRef.current) {
        stickToBottomRef.current = false;
        setShowJumpToLatest(true);
      }
    } else if (gap < 1) {
      stickToBottomRef.current = true;
      // 同一个值不重复提交，滚动事件每帧都在触发
      setShowJumpToLatest(prev => (prev ? false : prev));
    }
  }, []);

  // 新对话页面状态
  /**
   * A62：新对话的思考强度档位。`''` = 用 CLI 自己的默认。
   *
   * 只活在内存里（刷新即丢）—— 新会话还没建，
   * 没地方可存；首条消息发出时才由 useChat 一并落库。
   */
  const [newChatReasoning, setNewChatReasoning] = useState('');
  /**
   * 点了哪个 Agent 的头像 → 弹它的详情（P7）。
   *
   * 群聊里一条消息一个作者，一对一里作者固定是会话绑定的 Agent，
   * 两处都走这个 state + 一个 AgentDetailModal。头像本来就是「这是谁」
   * 的最强暗示，点开看详情是用户的第一直觉 —— 以前这个手势是死的。
   */
  const [detailAgentId, setDetailAgentId] = useState<string | null>(null);

  const isGroup = currentSession?.kind === 'group';
  const memberIds = currentSession?.agentIds ?? [];
  const orchestration = currentSession?.orchestration ?? 'dispatch';
  const isGroupReview = isGroup && isGroupReviewMode(orchestration);
  const isResearch = isGroup && orchestration === 'research';
  const replyOwner = isGroup && usesGroupReplyOwner(orchestration)
    ? groupReplyOwnerOf(currentSession.groupReplyOwner, memberIds) : undefined;
  const groupModels = useGroupDefaultModels(isGroup && usesGroupModelDefaults(orchestration) ? currentSession.id : undefined, memberIds);
  const openCollaboration = useRef<() => void>(null);
  const [savingOwner, setSavingOwner] = useState<string>();
  const savingGroup = isGroup && (savingOwner === currentSession.id || groupModels.saving);
  async function changeCoordinator(owner: string) {
    if (!isGroup || savingGroup || owner === replyOwner) return;
    const id = currentSession.id;
    setSavingOwner(id);
    try { await onGroupReplyOwnerChange(id, owner); }
    finally { setSavingOwner(value => value === id ? undefined : value); }
  }

  /** 群聊成员（反查注册表拿头像/名字/在线状态） */
  const groupMembers = useMemo(
    () => memberIds.map(id => getAgent(id)).filter((a): a is RegisteredAgent => !!a),
    [memberIds, getAgent]
  );
  // A missing registry entry must not silently move the coordinator to another member.
  const coordinatorOptions = memberIds.map(id => getAgent(id) ?? { id, name: id });

  // 群聊自己的发送通道：多 Agent、按编排模式调度，与一对一的 useChat 分开
  const group = useGroupChat({
    currentSessionId: currentSession?.id ?? null,
    agentIds: memberIds,
    orchestration,
    permissionMode,
    // 本地新建的群还没落库，改名只能随首条消息一起交给后端（见 useGroupChat）
    title: currentSession?.title,
    upsertMessage: (msg, beforeId) => {
      if (!currentSessionId) return;
      upsertGroupMessage(currentSessionId, msg, beforeId);
    },
    onInviteSync,
  });
  const research = useResearchQueue(isResearch ? currentSessionId ?? undefined : undefined, refreshMessages, permissionMode);
  const researchActive = isResearch && (group.isLoading || research.queue?.active === true);
  const loading = group.isLoading || (isGroup ? researchActive : isLoading);
  const composerKey = currentSession?.id ?? '';
  const draftExtras = useMemo(() => {
    const existing = composerDrafts.get(composerKey);
    if (existing) return existing;
    const draft: ComposerDraftExtras = { attachments: readDraftFiles(composerKey) };
    composerDrafts.set(composerKey, draft);
    return draft;
  }, [composerDrafts, composerKey]);
  const queuesResearch = isResearch && (researchActive || research.queue?.paused || research.queue?.items.length || research.queue?.task?.decision);
  const editing = composerKey ? readTurnDraft(composerKey) : undefined;
  const skippedReply = useSkippedFailures()[composerKey];
  const [reviewEdit, setReviewEdit] = useState<{
    session: string; tailId: string; message: string; draft: string; onAccepted?: () => void;
    replyTargets?: GroupReplyTarget[];
    files: ComposerDraftExtras['attachments'];
  }>();
  useEffect(() => setReviewEdit(undefined), [composerKey, inputValue, editing?.tailId, selectedModel]);
  const inputRef = useRef(inputValue);
  inputRef.current = inputValue;
  const isAssistant = isAssistantChat(currentSession?.id);
  const directTaskControls = !!currentSession && !isGroup;
  const sendTarget = useRef({ id: currentSessionId, send: onSendMessage });
  sendTarget.current = { id: currentSessionId, send: onSendMessage };
  const groupQueue = isGroup && !group.workflow && isOrdinaryGroupMode(orchestration);
  const steerRound = groupQueue && (group.progress?.status === 'running' && group.progress.steps.some(s => s.canSteer)
    ? group.progress.roundId : group.guideRound);
  const queueOwner = (directTaskControls || groupQueue) && messagesLoaded && !currentSession?.isLocal ? currentSession?.id : undefined;
  const lastQueueRun = useRef<{ owner: string; run: string }>();
  const followups = useChatFollowups(queueOwner, loading, snapshot => {
    if (!queueOwner || loading || !currentSession || sendTarget.current.id !== queueOwner) return;
    if (snapshot.active && lastQueueRun.current?.run !== snapshot.active.runId) {
      lastQueueRun.current = { owner: queueOwner, run: snapshot.active.runId };
      const active = snapshot.active;
      if (groupQueue) void group.watchGroup(active);
      else void onSendMessage(active.message, { keepComposerDraft: true, queueRun: active });
    } else if (!snapshot.active && !snapshot.dispatching && (!snapshot.items.length || snapshot.paused)) {
      // A fast turn between two longer streams may never have been attached locally.
      // Reconcile once at the end, never overwrite a generation still in progress.
      const watched = lastQueueRun.current?.owner === queueOwner;
      if (watched) lastQueueRun.current = undefined;
      if (watched || (snapshot.lastSent && !currentSession.messages.some(item => item.id === snapshot.lastSent))) {
        void refreshMessages(queueOwner, true);
      }
    }
  }, groupQueue);
  // The host can outlive the tab. The first followup fetch may have arrived
  // during startup, before the direct stream was ready to be watched.
  const hostRun = queueOwner && !groupQueue ? activeRuns?.find(run => run.sessionId === queueOwner) : undefined;
  useEffect(() => {
    if (loading || !hostRun?.runId || lastQueueRun.current?.run === hostRun.runId) return;
    const timer = window.setTimeout(() => void followups.refresh(), 600);
    return () => window.clearTimeout(timer);
  }, [loading, hostRun?.runId, followups.refresh]);
  const handoffAttemptedRef = useRef<string | null>(null);
  const queuedHandoff = useSyncExternalStore(subscribeHandoffs, handoffSequence);
  useEffect(() => {
    if (currentSessionId !== ASSISTANT_SESSION_ID || !currentSession || isGroup) return;
    if (!messagesLoaded || messagesFailed || loading || agentSwitching || pausing || !currentSession.agentId ||
        hostRun || followups.queue.active || followups.queue.dispatching || followups.queue.items.length || currentSession.pausedMessageId) return;
    const next = peekAssistantHandoff();
    if (!next || handoffAttemptedRef.current === next.id) return;
    handoffAttemptedRef.current = next.id;
    const taken = takeAssistantHandoff(next.id);
    if (!taken) return;
    void Promise.resolve(sendTarget.current.send(taken.prompt, { keepComposerDraft: true, assistantHandoff: true })).catch(() => {});
  }, [currentSessionId, currentSession, isGroup, messagesLoaded, messagesFailed, loading, agentSwitching, pausing, queuedHandoff,
    hostRun, followups.queue]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const submitResearch = async (message: string, mode: 'queue' | 'steer', onAccepted?: () => void) => {
    if (!currentSession || !messagesLoaded || messagesFailed) return;
    const draft = inputRef.current;
    if (await research.submit(message, mode)) {
      clearInputIfUnchanged(draft);
      onAccepted?.();
    }
  };

  const workflowDraft = useMemo<{ source?: string }>(() => ({}), [currentSessionId]);

  /**
   * 打开会话时「直接落在最后一条」，之后新消息才做平滑滚动。
   *
   * ## 为什么原来会「从第一条划到最后一条」
   *
   * 之前只有一句 `scrollIntoView({ behavior: 'smooth' })`，挂在
   * `currentSession.messages` 上。切会话时消息是异步取回来的：
   *   ① 先渲染 0 条（容器滚动位置 = 0，也就是顶部）；
   *   ② 消息到了 → 依赖变化 → 触发**平滑**滚动 → 用户看到一条长动画
   *      从第一条一路滑到最后一条。
   * 会话越长，这段动画越久，观感上像「页面自己在翻页」。
   *
   * ## 现在的判据
   *
   * 一个 ref 记住「上一次渲染的会话 id」，id 一变就置 `pendingJump`：
   * 等消息真的到了（`length > 0`）用 `behavior: 'auto'` **一次跳到底**，
   * 然后清掉标记。之后同一会话里的新消息才走 smooth —— 那时用户已经在
   * 底部附近，平滑滚动是「跟着新内容走」，不是「重新翻一遍聊天记录」。
   *
   * ⚠️ A24 修：这两个 ref 的复位原先写在 `useEffect` 里，而滚动本身在
   *    `useLayoutEffect` 里 —— **布局 effect 先跑，此时标记还是上一个会话
   *    留下的 false**，于是切到一个「消息已在缓存里」的会话时走的是 smooth
   *    分支：整段历史从第一条平滑滚到最后一条，正是原话里的「页面跳动」。
   *    现在把 id 比对放进同一个布局 effect，切会话的那一帧必定是硬跳。
   *
   * 空会话（新群 / 新对话）不会卡住：`length === 0` 时直接 return，
   * 标记留到首条消息进来时才消费。
   */
  const lastSessionIdRef = useRef<string | undefined>(undefined);
  const pendingJumpRef = useRef(true);

  const messageAnchor = useMemo(() => {
    if (routeSessionId !== currentSession?.id || !location.hash.startsWith('#msg-')) return;
    try { return decodeURIComponent(location.hash.slice('#msg-'.length)); } catch { return undefined; }
  }, [currentSession?.id, location.hash, routeSessionId]);
  const anchorRefreshRef = useRef<string>();
  const scrolledAnchorKey = useRef<string>();
  const sessionMessages = currentSession?.messages;
  useEffect(() => {
    if (!routeSessionId || !messageAnchor || !messagesLoaded || loading || anchorRefreshRef.current === location.key) return;
    if (sessionMessages?.some(message => message.id === messageAnchor)) return;
    // 定时任务的回复由后台写入，已打开的会话可能仍在显示缓存。
    anchorRefreshRef.current = location.key;
    void refreshMessages(routeSessionId, true);
  }, [loading, location.key, messageAnchor, messagesLoaded, refreshMessages, routeSessionId, sessionMessages]);

  /**
   * ⚠️ 必须是 `useLayoutEffect`，不能是 `useEffect`。
   *
   * 消息是**异步**取回来的：`useEffect` 在浏览器绘制之后才跑，所以用户
   * 会先看到一帧「消息停在顶部」，再被拽到底部 —— 会话越长这一帧越明显，
   * 观感就是「打开聊天记录时闪了一下」。`useLayoutEffect` 在绘制前把
   * 滚动位置定好，这一帧根本不存在。
   */
  useLayoutEffect(() => {
    const sessionId = currentSession?.id;
    // 切会话：标记必须在**同一次布局 effect 里**置位，不能等 passive effect
    if (lastSessionIdRef.current !== sessionId) {
      lastSessionIdRef.current = sessionId;
      pendingJumpRef.current = true;
      // 新会话必定落在底部，「跟随」状态跟着复位（否则上一个会话里
      // 上滑留下的 false 会让新会话永远不跟）
      stickToBottomRef.current = true;
      setShowJumpToLatest(false);
    }

    const el = messagesEndRef.current;
    const container = scrollContainerRef.current;
    if (!el || !container) return;

    // 注意：消息容器带 24px 底部内边距（p-6），`scrollIntoView(block:end)`
    // 对齐的是「零高度锚点的底部」，会停在 padding 之上，留下约 23px 空档，
    // 看着没贴底。所以直接拉 scrollTop 到 scrollHeight，确保真正贴底。
    const snapToBottom = () => {
      container.scrollTop = container.scrollHeight;
    };

    // Resolve once per navigation, after the message has mounted. Later replies must not pull the user back.
    if (!messageAnchor) scrolledAnchorKey.current = undefined;
    const anchor = messageAnchor && scrolledAnchorKey.current !== location.key &&
      container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageAnchor)}"]`);
    if (anchor) {
      scrolledAnchorKey.current = location.key;
      pendingJumpRef.current = false;
      anchor.scrollIntoView({ behavior: 'auto', block: 'center' });
      if (container.scrollHeight - container.clientHeight - container.scrollTop > SCROLL_UNSTICK_GAP) leaveLatest();
      return;
    }

    if (pendingJumpRef.current) {
      if ((currentSession?.messages.length ?? 0) === 0) return;
      pendingJumpRef.current = false;
      snapToBottom();
      // 图片 / 代码块 / markdown 的高度是**渲染后**才确定的，
      // 首帧跳到底可能还差一截。下一帧再补一次，用户看不到中间过程。
      requestAnimationFrame(() => { if (stickToBottomRef.current) snapToBottom(); });
      return;
    }

    /**
     * A1：流式跟随不再用 `scrollIntoView({ behavior: 'smooth' })`。
     *
     * 流式期间每次消息提交（约一帧一次）都会重跑这个 effect，而 smooth
     * 动画的每段都被下一个目标打断 —— 画面表现为内容在底部附近持续抖动，
     * 且用户手动上滑会被强行拽回。现在只有「贴底」状态才写一次 scrollTop，
     * 上滑后彻底放手。
     *
     * 高度变化本身由下面的 ResizeObserver 兜（平滑揭示、轨迹折叠、图片
     * 渲染都发生在消息数组不变的时候）。
     */
    if (stickToBottomRef.current) snapToBottom();
  }, [currentSession?.id, currentSession?.messages, currentSession?.switches, research.queue?.proposal?.id, location.key, messageAnchor, leaveLatest]);

  useChatBottomPin(scrollContainerRef, stickToBottomRef);

  const sendEdited = (message: string, onAccepted?: () => void, replyTargets?: GroupReplyTarget[], confirmed = false) => {
    if (!currentSession || !editing || loading || agentSwitching || pausing || !messagesLoaded || messagesFailed) return;
    const turn = lastTurn(currentSession.messages);
    if (!turn || turn.prompt.id !== editing.userId || turn.tailId !== editing.tailId) {
      MessagePlugin.warning(t('chat.edit.stale'));
      return;
    }
    if (!confirmed && (!turn.replies.length || turn.replies.some(row => retryNeedsReview(row.blocks, row.toolCalls)))) {
      setReviewEdit({ session: composerKey, tailId: turn.tailId, message, draft: inputValue, onAccepted, replyTargets, files: draftExtras.attachments });
      return;
    }
    setReviewEdit(undefined);
    if (confirmed && reviewEdit?.files !== draftExtras.attachments) {
      MessagePlugin.info(t('chat.edit.changed'));
      return;
    }
    const editTurn: TurnEdit = { userId: turn.prompt.id, tailId: turn.tailId, confirmed,
      unansweredContent: turn.replies.length ? undefined : turn.prompt.content };
    if (!isGroup) {
      void onSendMessage(message, { editTurn, onAccepted });
      return;
    }
    // Parallel replies may finish out of order. Temporary progress notes have no database row.
    const replyIds = turn.replies.filter(row => row.groupPhase !== 'note').map(row => row.id);
    void group.sendGroupMessage(message, {
      editTurn: { ...editTurn, replyIds, unansweredContent: replyIds.length ? undefined : turn.prompt.content },
      replyTargets: isGroupReview ? undefined : replyTargets,
      expectedReplyOwner: replyOwner,
      onAccepted: () => {
        upsertGroupMessage(composerKey, { ...turn.prompt, content: message }, undefined, turn.tailId);
        const draft = readTurnDraft(composerKey);
        if (draft?.userId === editing.userId && draft.tailId === editing.tailId) {
          writeTurnDraft(composerKey);
          clearInputIfUnchanged(inputValue, editing.previous);
        }
        onAccepted?.();
      },
    });
  };

  const handleSend = (message: string, replyTargets?: GroupReplyTarget[], onAccepted?: () => void) => {
    if (!currentSession || agentSwitching || pausing || !messagesLoaded || messagesFailed) return false;
    if (hostRun && !loading && !editing) {
      // The original stream is being reattached. Preserve the draft until it
      // can be submitted through the ordinary queue.
      void followups.refresh();
      MessagePlugin.info(t('chat.watch.reattach'));
      return false;
    }
    if (editing) {
      sendEdited(message, onAccepted, replyTargets);
      return false;
    }
    if (!isGroupReview && !currentSession.isLocal && currentSession.messages.length > 0 && parseChatInvite(message, allAgents)) {
      if (loading) {
        MessagePlugin.info(t('chat.inviteBusy'));
        return;
      }
      const draft = inputRef.current;
      void group.sendGroupMessage(message, {
        invite: true,
        onAccepted: () => clearInputIfUnchanged(draft),
      });
      return;
    }
    if (isGroup) {
      if (isResearch && !researchActive && !replyTargets?.length && !draftExtras.attachments.length) {
        const id = research.continuationFor(message, lastTurn(currentSession.messages)?.prompt.id);
        if (id) {
          const draft = inputRef.current;
          void research.continueTask(id).then(ok => {
            if (ok) { clearInputIfUnchanged(draft); onAccepted?.(); }
          });
          return false;
        }
      }
      if (queuesResearch) {
        if (replyTargets?.length || groupReplyTargets(message, groupMembers).length) {
          MessagePlugin.info(t('chat.input.finishCurrentResearch'));
          return false;
        }
        void submitResearch(message, 'queue', onAccepted);
        return false;
      }
      onInputChange('');
      void group.sendGroupMessage(message, {
        replyTargets: isGroupReview ? undefined : replyTargets,
        expectedReplyOwner: replyOwner,
      });
    } else if (!currentSession.agentId) {
      MessagePlugin.info(t('chat.new.noReadyAgent'));
    } else {
      void onSendMessage(message);
    }
  };

  const applyGuidance = async (item: ChatFollowup, onAccepted: () => void, continueQueue?: boolean) => {
    const keepQueued = (separate = false) => {
      MessagePlugin.info(t(followups.queue.paused ? 'chat.input.guidePaused'
        : separate ? 'chat.input.guideSeparate' : 'chat.input.guideQueued'));
    };
    if (item.directed && (loading || currentSession?.pausedMessageId)) return keepQueued(true);
    if (groupQueue) {
      if (queuedContent(item.message).text.trim().length > 1500) return keepQueued(true);
      if (!steerRound || !group.isLoading || !queueOwner) return keepQueued();
      try {
        const response = await api.post('/api/group-chat/adjust', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: queueOwner, roundId: steerRound, action: 'steer', queueItemId: item.id, version: item.version }),
        });
        if (response.status === 202) return keepQueued();
        if (!response.ok) throw Error((await response.json()).error);
        onAccepted();
      } catch (error) {
        MessagePlugin.error((error as Error).message || '未能调整本轮任务');
        void followups.refresh();
      }
      return;
    }
    if (!directTaskControls || agentSwitching || pausing || !messagesLoaded || messagesFailed) return;
    if (loading) {
      // A client can become steerable between queue snapshots. Ask the
      // server about this exact run instead of rejecting a stale snapshot.
      const runId = followups.queue.steerRunId ?? followups.queue.active?.runId;
      if (!queueOwner || !runId) return keepQueued();
      try {
        const response = await api.post('/api/sessions/' + encodeURIComponent(queueOwner) + '/followups/steer', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId, id: item.id, version: item.version }),
        });
        if (response.status === 202) return keepQueued();
        if (!response.ok) throw Error((await response.json()).error);
        upsertGroupMessage(queueOwner, { id: item.id, role: 'user', content: item.message, timestamp: new Date() });
        onAccepted();
      } catch (error) {
        MessagePlugin.error((error as Error).message || '未能确认引导已送达');
        void followups.refresh();
      }
      return;
    }
    await sendTarget.current.send(item.message, {
      keepComposerDraft: true, queueItemId: item.id, continueQueue, resumePausedMessageId: currentSession?.pausedMessageId ?? undefined, onAccepted,
    });
  };

  /**
   * 引用（A34）：把消息里选中的一段文字以 Markdown 引用块追加到输入框。
   *
   * 保留用户已经输入的内容（空行分隔），多行逐行加 `> `。不覆盖、不清空 ——
   * 「引用」是补充上下文，不是替换用户正在写的东西。
   */
  const handleQuote = useCallback(
    (text: string) => {
      const t = text.trim();
      if (!t) return;
      const quoted = t.split('\n').map(line => `> ${line}`).join('\n');
      const base = inputValue.replace(/\s+$/, '');
      onInputChange(base ? `${base}\n\n${quoted}\n` : `${quoted}\n`);
    },
    [inputValue, onInputChange]
  );

  const handleReviewAsk = useCallback(async (message: string) => {
    if (loading || agentSwitching || !messagesLoaded || messagesFailed) return false;
    if (!isGroup) return (await onSendMessage(message, { keepComposerDraft: true })) !== false;
    if (!memberIds.length) return false;
    if (queuesResearch) return research.submit(message, 'queue');
    await group.sendGroupMessage(message);
    return true;
  }, [loading, agentSwitching, messagesLoaded, messagesFailed, isGroup, onSendMessage, memberIds.length, queuesResearch, research.submit, group.sendGroupMessage]);

  // Focus the visible composer only. Other conversations can remain mounted.
  const fillComposer = useCallback(
    (text: string) => {
      onInputChange(text);
      // 等这一帧渲染完再聚焦，否则 focus 会被随后的 value 更新打断
      requestAnimationFrame(() => {
        const textarea = findComposerTextarea(inputWrapRef.current?.querySelector('t-chat-sender') ?? null);
        if (!textarea) return;
        textarea.focus();
        // 光标落到末尾：接着改比从头改更常见
        const end = textarea.value.length;
        textarea.setSelectionRange(end, end);
      });
    },
    [onInputChange]
  );
  const [mentionMenu, setMentionMenu] = useState<{ sessionId: string; agentId: string; x: number; y: number }>();
  const canMention = isGroup && !isGroupReview && !queuesResearch;
  const mentionMember = canMention && mentionMenu?.sessionId === currentSessionId
    ? groupMembers.find(member => member.id === mentionMenu?.agentId) : undefined;

  const handleEditMessage = useCallback((message: Message) => {
    const turn = currentSession && !currentSession.isLocal ? lastTurn(currentSession.messages) : undefined;
    if (turn?.prompt.id !== message.id) {
      MessagePlugin.warning(t('chat.edit.stale'));
      return;
    }
    if (loading || pausing) {
      MessagePlugin.info(t('chat.edit.busy'));
      return;
    }
    const existing = readTurnDraft(composerKey);
    if (existing?.userId === message.id && existing.tailId === turn.tailId) {
      fillComposer(inputRef.current);
      return;
    }
    if (draftExtras.attachments.length) {
      MessagePlugin.info(t('chat.edit.files'));
      return;
    }
    writeTurnDraft(composerKey, { userId: message.id, tailId: turn.tailId, previous: inputRef.current });
    fillComposer(message.content ?? '');
  }, [currentSession, loading, pausing, composerKey, draftExtras, fillComposer]);

  const skipFailure = (replyId: string, skip: boolean) => {
    if (!composerKey) return;
    if (!skip) return setFailureSkipped(composerKey, replyId, false);
    if (loading || currentSession?.messages.at(-1)?.id !== replyId) return;
    const draft = readTurnDraft(composerKey);
    if (draft?.tailId === replyId) {
      const prompt = currentSession.messages.find(row => row.id === draft.userId);
      writeTurnDraft(composerKey);
      setReviewEdit(undefined);
      // Detach edits from the failed round. Only undo an unchanged auto-fill.
      if (prompt && inputRef.current === prompt.content) clearInputIfUnchanged(prompt.content, draft.previous);
    }
    setFailureSkipped(composerKey, replyId, skip);
  };

  /**
   * 停止按钮的落点（A122）。
   *
   * 以前群聊这里给的是 `undefined`，于是下面 `handleStop ?? onStop` 把群聊的
   * 停止也接到了 1:1 的把手上 —— 而那一轮有多个 run、走的是另一条流，
   * 1:1 的把手根本不知道它们的 id，点了等于没点。停哪一轮，就必须由跑它的那个 hook 来停。
   */
  const handleStop = isGroup ? group.isLoading ? group.stopRun : isResearch ? () => void research.stop() : group.stopRun : onStop;

  // 已有会话的消息尚未加载时也是空数组，等加载完成再判断是否显示新会话空态。
  const showNewChatView =
    !currentSession ||
    (messagesLoaded && !messagesFailed && currentSession.messages.length === 0 && !isGroup);
  /** 消息还在路上：占位骨架，不做任何「换一整屏」的动作 */
  const showMessagesSkeleton = !!currentSession && !showNewChatView && !messagesLoaded && !messagesFailed;

  const draftFocusId = showNewChatView ? currentSession?.id : undefined;
  useEffect(() => {
    if (!draftFocusId) return;
    let frame = 0;
    let attempts = 0;
    const focus = () => {
      const editor = findComposerTextarea(inputWrapRef.current?.querySelector('t-chat-sender') ?? null);
      if (editor) editor.focus({ preventScroll: true });
      else if (++attempts < 12) frame = requestAnimationFrame(focus);
    };
    frame = requestAnimationFrame(focus);
    return () => cancelAnimationFrame(frame);
  }, [draftFocusId]);

  /**
   * 会话中的实时权限缺口（P4-5：提示不再只出现在新建对话页）。
   *
   * 原来这条提示只挂在 NewChatView 上，但会话里同样能改权限模式
   * （ChatInput 的选择器），群聊还能改成员 —— 承诺在各种入口都可能落不了地，
   * 只在新建页看得到，等于大部分时间看不到。
   *
   * 单聊：当前所选权限模式与会话 Agent 实际强制能力间的缺口。
   * 群聊：当前模式 × 每个成员的强制能力，点出具体是谁不行。
   */
  const livePermissionGap = useMemo(() => {
    if (isGroupReview) return null;
    if (isResearch) {
      const named = groupReplyTargets(inputValue, groupMembers);
      const lead = replyOwner === ASSISTANT_SESSION_ID ? groupAssistant?.agentId : replyOwner;
      const coordinator = lead && getAgent(lead);
      const targets = named.length ? named : coordinator ? [coordinator] : [];
      const blocked = targets.filter(member => blocksPermissionMode(permissionMode, member.permissionSupport));
      if (!blocked.length) return null;
      return t('chat.permissionGap.research', {
        mode: t(PERMISSION_MODE_TEXT[permissionMode]), names: blocked.map(member => member.name).join(t('contacts.memberSeparator')),
      });
    }
    if (isGroup) {
      const gaps = new Map<string, string[]>();
      for (const member of groupMembers) {
        if (!isModeGap(permissionMode, member.permissionSupport)) continue;
        const reason = supportLimitation(member.permissionSupport);
        gaps.set(reason, [...(gaps.get(reason) ?? []), member.name]);
      }
      if (!gaps.size) return null;
      return Array.from(gaps, ([reason, members]) => t('chat.permissionGap.group', {
        mode: t(PERMISSION_MODE_TEXT[permissionMode]), names: members.join(t('contacts.memberSeparator')), reason,
      })).join(' ');
    }
    return null;
  }, [isResearch, isGroupReview, isGroup, groupMembers, inputValue, replyOwner, groupAssistant?.agentId, getAgent, permissionMode, t]);

  /**
   * 群名。没起名的群用成员名兜底，与会话列表一致，
   * 否则同一个群在三个地方叫三个名字。
   *
   * 提成变量是因为它现在有两个消费者：会话头部和右侧群设置面板的栏头。
   */
  const groupTitle =
    currentSession?.title || groupMembers.map(m => m.name).join(t('contacts.memberSeparator')) || t('chat.groupFallback');

  // A115：群头像。用 Hook 而不是直接读 —— 群设置面板就在本组件里，
  // 用户点「换头像」后这里必须立刻跟着变，否则要等一次无关重渲染。
  const groupAvatar = useGroupAvatar(currentSession?.id);
  // 2026-11-12：自定义图片头像，渲染链 image > 预设 > 拼贴。
  const groupAvatarImage = useGroupAvatarImage(currentSession?.id);
  const jumpRunning = loading || currentSession?.messages.at(-1)?.isStreaming;
  const sessionRuns = currentSession ? activeRuns?.filter(run => run.sessionId === currentSession.id) ?? [] : [];

  // What the running turn really uses. Only differs from the selector when the change waits for the next message.
  const pendingPermission = (() => {
    const waiting = sessionRuns.filter(run => run.permissionScope === 'turn' && run.permissionMode &&
      run.permissionMode !== permissionMode);
    if (!waiting.length) return null;
    const next = t(PERMISSION_MODE_TEXT[permissionMode]);
    return [...new Set(waiting.map(run => run.permissionMode!))].map(mode => {
      const names = waiting.filter(run => run.permissionMode === mode)
        .map(run => groupMembers.find(member => member.id === run.agentId)?.name ?? run.agentId ?? '');
      const current = t(PERMISSION_MODE_TEXT[mode]);
      return isGroup ? t('chat.permission.pendingGroup', { names: [...new Set(names)].join(t('contacts.memberSeparator')), current, next })
        : t('chat.permission.pending', { current, next });
    }).join(' ');
  })();

  // A team's assignments belong after the question, before the replies they explain.
  const assignments = !isResearch && (orchestration === 'leader' || orchestration === 'supervisor' ||
    group.progress?.assignments === true);
  // Research has its own evidence timeline and a conversational handoff.
  // Successful discussions end at the final answer. Keep live controls and unfinished outcomes accessible.
  const showProgress = group.progress && group.progress.status !== 'done';
  const groupActivity = isGroup && !isResearch && currentSession && (assignments || showProgress) && (
    <BlackboardBar key={`progress-${currentSession.id}`} sessionId={currentSession.id} inline={assignments} showBoard={assignments}
      progress={group.progress} onStop={group.stopRun} members={groupMembers} messages={currentSession.messages}
      running={loading} latestMessageId={loading ? undefined : currentSession.messages.at(-1)?.id} />
  );

  return (
    <>
      {isGroup && currentSession && <>
        <GroupChatHeader
          sessionId={currentSession.id}
          activeMembers={activeRuns?.flatMap(run => run.sessionId === currentSession.id && run.agentId &&
            run.activity !== 'approval' ? [run.agentId] : [])}
          title={groupTitle}
          settingsOpen={!!groupSettings}
          onGroupSettings={onGroupSettings}
          members={groupMembers}
          onRename={onRenameGroup}
          onShowAgentDetail={setDetailAgentId}
          onBack={onBack}
          groupAvatar={groupAvatar}
          groupAvatarImage={groupAvatarImage}
          detailsAction={groupDetailsAction}
        />
        <GroupCollaborationPanel key={currentSession.id} sessionId={currentSession.id} groupTitle={groupTitle} research={isResearch}
          onMemoryChange={onResearchMemoryChange} openFromComposer={openCollaboration}
          settings={<>
            <div className="group-collaboration-section clab-setting-surface">
              <GroupCollaborationMode key={orchestration} mode={orchestration} onChange={onOrchestrationChange} disabled={loading} />
              {replyOwner && <div className="clab-setting-surface clab-setting-row flex-wrap" data-group-reply-setting>
                <span className="clab-setting-row__heading">{t('chat.groupReply.default')}</span>
                <div className="clab-setting-row__control">
                  <GroupReplyOwnerSelect members={coordinatorOptions}
                    assistant={groupAssistant} owner={replyOwner} disabled={loading || savingGroup}
                    onChange={changeCoordinator} />
                </div>
              </div>}
              {usesGroupModelDefaults(orchestration) &&
                <GroupDefaultModels members={groupMembers} models={groupModels} owner={replyOwner} researchPermission={isResearch ? permissionMode : undefined}
                  profileModels={research.queue?.profileModels} />}
              {['dispatch','leader','supervisor','research'].includes(orchestration) &&
                <TeamBlueprints sessionId={currentSession.id} mode={orchestration} coordinator={replyOwner} autoReview={currentSession.groupAutoReview}
                  verification={isResearch ? undefined : policy => <GroupVerification
                    policy={policy} disabled={loading}
                    checked={orchestration === 'dispatch' ? !!currentSession.groupAutoReview : orchestration === 'supervisor'}
                    onChange={next => orchestration === 'dispatch' ? onOrchestrationChange('dispatch',next)
                      : onOrchestrationChange(next ? 'supervisor' : 'leader')} />} />}
            </div>
            <GroupAnnouncement memory={currentSession.groupMemory} onSave={onSaveGroupMemory} />
          </>}
          assignments={<div className="clab-setting-surface p-1">
            <GroupAssignmentsSetting sessionId={currentSession.id} revision={research.queue?.revision} />
            <label className="clab-setting-row cursor-pointer border-t border-[var(--tc-edge)]">
              <span className="clab-setting-row__text">
                <strong className="clab-setting-row__heading">{t('attention.delegation')}</strong>
                <span className="clab-setting-row__hint block">{t('attention.delegationHelp')}</span>
              </span>
              <input type="checkbox" className="shrink-0 accent-[var(--td-brand-color)]" checked={research.queue?.delegated === true}
                disabled={research.pending || !research.queue}
                onChange={event => void research.setDelegated(event.target.checked)} />
            </label>
          </div>}
          tools={<>
            <section>
              <h3 className="group-tool-heading">任务运行</h3>
              <div className="group-collaboration-section clab-setting-surface">
                {groupModeChoices(orchestration)[0] === 'dispatch' &&
                  <GroupCollaborationMode key={orchestration} mode={orchestration} advanced autoReview={currentSession.groupAutoReview}
                    onChange={onOrchestrationChange} disabled={loading} />}
                <TeamLimits sessionId={currentSession.id} />
                <GroupWorkflowSetting sessionId={currentSession.id} memberIds={memberIds} memberNames={groupMembers.map(member => member.name)}
                  draft={workflowDraft} running={group.isLoading} onRun={(source, recovery) => void group.runWorkflowScript(source, recovery)} />
              </div>
            </section>
            <section>
              <h3 className="group-tool-heading">团队管理</h3>
              <div className="group-collaboration-section clab-setting-surface">
                <TeamMemory sessionId={currentSession.id} />
                <TeamSpace sessionId={currentSession.id} />
              </div>
            </section>
          </>} />
      </>}

      {/* 点头像弹出的 Agent 详情弹窗：群聊与一对一消息流共用 */}
      <AgentDetailModal
        open={!!detailAgentId}
        agent={detailAgentId ? getAgent(detailAgentId) : undefined}
        onClose={() => setDetailAgentId(null)}
      />

      {/* 聊天正文与设置分别滚动，窄屏的设置栏定位在会话区内。 */}
      <div data-chat-page className="relative flex min-h-0 flex-1" onContextMenu={event => {
        if (!canMention || !currentSessionId || !(event.target instanceof Element)) return;
        const agentId = event.target.closest<HTMLElement>('[data-group-mention-avatar]')?.dataset.groupMentionAvatar;
        if (!agentId || !groupMembers.some(member => member.id === agentId)) return;
        event.preventDefault();
        event.stopPropagation();
        setMentionMenu({ sessionId: currentSessionId, agentId, x: event.clientX, y: event.clientY });
      }}>
        {mentionMenu && mentionMember && <ContextMenu x={mentionMenu.x} y={mentionMenu.y}
          onClose={() => setMentionMenu(undefined)}
          items={[{
            key: 'mention',
            label: '@ ' + groupMentionName(mentionMember, groupMembers),
            onSelect: () => {
              const named = groupReplyTargets(inputValue, groupMembers).some(member => member.id === mentionMember.id);
              if (groupSettings) closeGroupSettings();
              fillComposer(named ? inputValue : toggleGroupMention(inputValue, groupMembers, mentionMember));
            },
          }]} />}
        <div className="relative flex min-w-0 flex-1 flex-col">
          <div className="shrink-0 px-4">
            <div ref={setStatusHost} className="tc-chat-column tc-session-status" data-session-status>
              {currentSession && !isResearch && <RunWatch
                runs={sessionRuns} sessionId={currentSession.id} container={scrollContainerRef}
                onLocate={leaveLatest} onReconnect={hostRun && !loading ? () => {
                  lastQueueRun.current = undefined;
                  void followups.refresh();
                } : undefined} />}
            </div>
          </div>
          {messagesFailed && currentSession && <SessionHistoryError key={currentSession.id}
            onRetry={() => refreshMessages(currentSession.id, true)} />}
          {/* A1：滚动区外面再包一层 `relative`，只为给「回到最新」提供定位
              基准 —— 按钮不能挂在滚动容器**内部**，那样它会跟着内容一起滚走。
              `flex-col + min-h-0` 与原结构等价，滚动容器仍然是唯一的
              `data-chat-scroll`。 */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {currentSession && !showNewChatView && !showMessagesSkeleton && !messagesFailed &&
            <ConversationNavigator key={'navigator-' + currentSession.id} sessionId={currentSession.id} messages={currentSession.messages}
              scrollRef={scrollContainerRef} onBeforeJump={leaveLatest} writable={!currentSession.archivedAt && !isResearch} />}
          {/* 消息区域。`data-chat-scroll` 是给打靶脚本量的：
              切换会话时这个容器的 scrollTop 变了几次（换成平滑滚动会动
              几十次，见 useLayoutEffect 里的 pendingJump 说明）。

              `[overflow-anchor:none]`：贴底由我们自己接管（scrollTop 写入 +
              ResizeObserver）。不关掉浏览器的滚动锚定，它会在同一帧再改写
              一次 scrollTop，两个策略互相打架，表现为底部轻微来回。
              `[scrollbar-gutter:stable]`：滚动条从无到有时不改变内容宽度。
              正文是中文整段折行，宽度少 15px 会整篇重排一次。 */}
          <div
            ref={scrollContainerRef}
            data-chat-scroll
            className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-6 [overflow-anchor:none] [scrollbar-gutter:stable]"
            onScroll={handleScrollFollow}
            onWheelCapture={event => {
              const body = event.currentTarget;
              if (!stickToBottomRef.current || event.deltaY >= 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
                  event.ctrlKey || event.shiftKey || body.scrollTop <= 0) return;
              // 在下一次流式布局前解除跟随。表格或工具输出还能上滚时只滚动内部。
              for (let el = event.target; el instanceof Element && el !== body; el = el.parentElement ?? body) {
                if (el.scrollHeight <= el.clientHeight) continue;
                const style = getComputedStyle(el);
                if (/^(auto|scroll)$/.test(style.overflowY) && (el.scrollTop > 0 || style.overscrollBehaviorY !== 'auto')) return;
              }
              leaveLatest();
            }}
          >
            {showNewChatView && draftSetup ? (
              <div className="tc-chat-column flex min-h-full flex-col items-center justify-center py-3" data-first-setup="">
                <div><DetailEmptyState message={t('chat.new.subtitle')} description={t('chat.first.keepDraft')} /></div>
                <button type="button" className="tc-btn-brand max-w-full" onClick={draftSetup.run}>
                  <span className="truncate">{draftSetup.label}</span>
                </button>
              </div>
            ) : showNewChatView && isAssistant && !isAssistantTopic(currentSession?.id) ? (
              <div className="tc-chat-column flex min-h-full flex-col justify-center py-3" data-personal-starters="">
                <div>
                  <DetailEmptyState message={t('chat.personal.greeting')}
                    description={t('chat.personal.hint')} />
                </div>
                {!inputValue && !loading && <div className="flex flex-wrap justify-center gap-2">
                  {(['preference', 'reminder', 'priority'] as const).map(key => (
                    <CompactButton key={key} variant="outline" onClick={() => fillComposer(t(`chat.personal.${key}Draft`))}>
                      {t(`chat.personal.${key}`)}
                    </CompactButton>
                  ))}
                </div>}
              </div>
            ) : showNewChatView && isAssistantTopic(currentSession?.id) ? (
              <div className="tc-chat-column flex h-full items-center justify-center py-3">
                <div><DetailEmptyState message={t('chat.personal.topic')} description={t('chat.personal.topicHint')} /></div>
              </div>
            ) : showNewChatView ? (
              <div className="flex h-full min-h-24">
                <DetailEmptyState message={t('chat.new.subtitle')} />
              </div>
            ) : showMessagesSkeleton ? (
              <MessagesSkeleton />
            ) : isGroup && orchestration === 'discussion' && !messagesFailed && !loading &&
              currentSession?.messages.length === 0 && !inputValue.trim() ? (
              <div className="tc-chat-column flex min-h-full flex-col justify-center py-3" data-discussion-starters="">
                <div>
                  <DetailEmptyState message={t('chat.discussion.title')} description={t('chat.discussion.hint')} />
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {(['choose', 'critique', 'ideas'] as const).map(key => (
                    <CompactButton key={key} variant="outline" data-discussion-example={key}
                      onClick={() => fillComposer(t(`chat.discussion.${key}Draft`))}>
                      {t(`chat.discussion.${key}`)}
                    </CompactButton>
                  ))}
                </div>
              </div>
            ) : (
              <>
                <ChatMessages
                historyOrigin="latest"
                messages={currentSession!.messages}
                activeRuns={sessionRuns}
                switches={isGroup ? undefined : currentSession?.switches}
                models={models}
                messagesEndRef={messagesEndRef}
                getAgent={getAgent}
                agent={currentAgent}
                groupMode={isGroup}
                onRetrieveVideo={!isGroup && !isAssistant && currentSession?.agentId === 'qoder' && !loading &&
                  !agentSwitching && !modelSwitching && !editing && messagesLoaded && !messagesFailed
                  ? id => void onSendMessage(`/取回视频 ${id}`, { keepComposerDraft: true }) : undefined}
                groupActivity={groupActivity}
                researchMode={isResearch}
                researchTask={isResearch ? research.queue?.task : undefined}
                groupFollowup={isGroup && <>
                  {isResearch && <ResearchQuestion research={research} active={researchActive} />}
                  {group.startup && <GroupStartupStatus {...group.startup} />}
                  {!loading && !isResearch && <TeamRecoveryNotice key={currentSession.id}
                    sessionId={currentSession.id} latest={currentSession.messages.at(-1)?.id}
                    onResume={teamRecovery => group.sendGroupMessage('', { teamRecovery })} />}
                </>}
                renderResearchActivity={isResearch ? process => <ResearchQueueBar key={currentSessionId}
                  research={research} active={researchActive} draft={messagesLoaded && !messagesFailed ? inputValue : ''} process={process} localExperiment
                  onStop={research.queue?.active ? undefined : handleStop}
                  onSubmit={mode => void submitResearch(inputValue, mode)} /> : undefined}
                onShowAgentDetail={setDetailAgentId}
                // A33：重新生成 / 分支。群聊里这两个能力不接
                // （语义说不清，见 App.tsx 的同名注释），不传即不渲染按钮。
                onChooseRetryModel={() => openModelsRef.current?.()}
                retryModel={selectedModel}
                retryBusy={loading || agentSwitchBusy || agentSwitching || modelSwitching}
                skippedReply={skippedReply}
                onSkipFailure={currentSession?.isLocal ? undefined : skipFailure}
                onRegenerate={onRegenerate}
                onBranch={onBranch}
                onForward={onForward}
                // A34：选中文字 → 复制 / 引用到输入框
                onQuote={handleQuote}
                onReviewAsk={handleReviewAsk}
                onOpenCredential={onOpenCredential}
                onAuthRecovered={onAuthRecovered}
                reviewPending={loading}
                onEditMessage={currentSession?.isLocal ? undefined : handleEditMessage}
                currentSessionId={currentSessionId}
                // 审批卡卡头「{name} 请求」（2026-11-18 内嵌化）：卡片长在
                // 消息流里，会话名由这里递下去
                assistantDisplayName={assistantDisplayName}
                sessionTitle={currentSession?.title ?? ''}
                // A97：验证面板要按这个目录探测「能跑哪些检查」
                sessionCwd={currentSession?.cwd}
              />
              </>
            )}

            {isResearch && research.queue?.proposal && <ResearchAssignmentPreview key={research.queue.proposal.id}
              proposal={research.queue.proposal} pending={research.pending} onDecide={research.decideAssignment} />}
            {isGroup && currentSession && <>
              <WorktreeReview key={`review-${currentSession.id}`} owner="group" id={currentSession.id}
                onPullRequestFeedback={onPullRequestFeedback} requestedReview={requestedReview}
                running={loading} latestMessageId={loading ? undefined : currentSession.messages.at(-1)?.id}
                agentName={id => groupMembers.find(member => member.id === id)?.name ?? id} />
            </>}
            {/* A207 补充（方案 C）：悬空回合只在对话流里留一条 38px 状态行，
                点「查看处理」才弹出轻量对话框；状态行跟着消息一起滚 ——
                滚动离开再回来、切走再切回、刷新后（useChat 落了 localStorage）
                都仍然在，用户能看出 agent 卡在哪一步。群聊走另一条编排链路，不接。 */}
            {!isGroup && resumeConfirm && onResolveResume && (
              <ResumeNotice info={resumeConfirm} onChoose={onResolveResume} />
            )}
          </div>

          {!showNewChatView && !showMessagesSkeleton && !messagesFailed && currentSession && (
            <ConversationTurnRail key={currentSession.id} messages={currentSession.messages}
              scrollRef={scrollContainerRef} onBeforeJump={leaveLatest} />
          )}

          {/* 覆盖在消息末端，显隐时不改变滚动范围。流式回复直接贴底，避免平滑滚动被下一次更新打断。 */}
          {showJumpToLatest && (
            <JumpToLatest running={jumpRunning} onJump={() => {
              stickToBottomRef.current = true;
              setShowJumpToLatest(false);
              pinToLatest();
            }} />
          )}
          </div>

          <div ref={inputWrapRef} data-chat-composer className="relative z-10 shrink-0">
          {!isGroup &&
            currentSession?.dangling &&
            !currentSession.pausedMessageId &&
            !loading &&
            currentSession.messages[currentSession.messages.length - 1]?.role === 'user' && (
              <DanglingNotice at={currentSession.dangling.at} />
            )}
          {editing && !loading && messagesLoaded && (
            <div data-turn-edit className="tc-chat-column flex flex-wrap items-center gap-2 px-2 pb-2 text-caption text-[var(--td-text-color-secondary)]">
              {reviewEdit?.session === composerKey && reviewEdit.tailId === editing.tailId && reviewEdit.draft === inputValue ? (
                <>
                  <span className="min-w-0 flex-1" role="alert">{t('chat.edit.review')}</span>
                  <CompactButton variant="text" onClick={() => setReviewEdit(undefined)}>{t('settings.common.cancel')}</CompactButton>
                  <CompactButton data-confirm-edit theme="primary" onClick={() => sendEdited(reviewEdit.message, reviewEdit.onAccepted, reviewEdit.replyTargets, true)}>
                    {t('chat.edit.confirm')}
                  </CompactButton>
                </>
              ) : (
                <>
                  <span role="status" className="min-w-0 flex-1">{t(editing.recovered ? 'chat.edit.recovered' : 'chat.edit.active')}</span>
                  <CompactButton variant="text" onClick={() => writeTurnDraft(composerKey)}>{t('chat.edit.detach')}</CompactButton>
                  <CompactButton variant="text" data-cancel-edit onClick={() => {
                    writeTurnDraft(composerKey);
                    fillComposer(editing.previous);
                  }}>{t('settings.common.cancel')}</CompactButton>
                </>
              )}
            </div>
          )}
          <ChatInput
            key={composerKey}
            statusHost={statusHost}
            session={currentSession}
            modelAgentId={currentAgent?.id ?? currentSession?.agentId}
            mediaAgents={allAgents}
            groupSuggestionRunId={queuesResearch ? undefined : group.suggestionRunId}
            skipSuggestion={!!skippedReply && skippedReply === currentSession?.messages.at(-1)?.id}
            draftExtras={draftExtras}
            inputValue={inputValue}
            selectedModel={selectedModel}
            models={models}
            modelSource={modelSource}
            onSetModelEnabled={onSetModelEnabled}
            configuredModels={configuredModels}
            onSelectUnverified={onProbeModel}
            isLoading={loading}
            permissionMode={permissionMode}
            materialOnly={isGroupReview}
            placeholder={isGroupReview ? t('chat.input.reviewDraftPlaceholder') : isResearch ? t('chat.input.researchPlaceholder') :
              isGroup && orchestration === 'ai-cross' ? t('chat.input.groupTaskPlaceholder') :
              isGroup && orchestration === 'discussion' ? t('chat.discussion.placeholder') :
              isAssistant ? t('chat.input.assistantPlaceholder') : undefined}
            draftControls={showNewChatView && !isAssistant ? (
              <NewChatControls agents={allAgents} agentId={currentSession?.agentId}
                onSelectAgent={id => onRebindAgent?.(id)} disabled={agentSwitching || agentSwitchBusy || modelSwitching} />
            ) : undefined}
            agentControls={currentSession && (isAssistant || !showNewChatView) && !isGroup && onRebindAgent ? (
              <>
                <NewChatControls agents={allAgents} agentId={currentSession.agentId} existing
                  onSelectAgent={onRebindAgent} disabled={loading || agentSwitching || agentSwitchBusy || modelSwitching} />
                {assistantDelegates && <AssistantDelegates delegates={assistantDelegates}
                  controller={currentSession.agentId} getAgent={getAgent} />}
              </>
            ) : undefined}
            agentSwitching={agentSwitching}
            openModelsRef={openModelsRef}
            modelSwitching={modelSwitching}
            sendBlocked={savingGroup || (isResearch && research.pending) || !messagesLoaded || messagesFailed || (showNewChatView && !!draftSetup) || (!!editing && loading) ||
              (!isGroup && !isAssistant && blocksPermissionMode(permissionMode, currentAgent?.permissionSupport))}
            onSend={handleSend}
            onStop={handleStop ?? onStop}
            onPause={directTaskControls && !editing ? onPause : undefined}
            pausing={pausing}
            paused={directTaskControls && !editing && !loading && !!currentSession?.pausedMessageId}
            onResume={directTaskControls && !editing && currentSession?.pausedMessageId ? guidance => {
              void onSendMessage(guidance ?? t('chat.input.resumeTask'), {
                keepComposerDraft: !guidance, resumePausedMessageId: currentSession.pausedMessageId!,
              });
            } : undefined}
            onGuide={directTaskControls || (groupQueue && group.isLoading) ? applyGuidance : undefined}
            followups={queueOwner ? followups : undefined}
            clearQueuedDraft={clearInputIfUnchanged}
            onChange={onInputChange}
            onModelChange={onModelChange}
            onPermissionModeChange={onPermissionModeChange}
            reasoningEffort={currentSession ? currentSession.reasoningEffort ?? '' : newChatReasoning}
            onReasoningEffortChange={
              !currentSession ? setNewChatReasoning :
                onReasoningEffortChange && !isGroup ? v => onReasoningEffortChange(currentSession.id, v) : undefined
            }
            mentionMembers={isGroup ? groupMembers : undefined}
            assistantAgents={isAssistant ? allAgents : undefined}
            groupControls={isGroup ? { mode: orchestration, owner: replyOwner, members: coordinatorOptions, assistant: groupAssistant, models: groupModels,
              profileModels: research.queue?.profileModels, disabled: loading || savingGroup,
              onOwnerChange: changeCoordinator, onSettings: () => openCollaboration.current?.() } : undefined}
            permissionGap={livePermissionGap}
            pendingPermission={pendingPermission}
            permissionSupport={isGroup ? undefined : currentAgent?.permissionSupport}
            // A73：模型浮层底部的「添加模型」—— 去设置页刷新模型清单
            onAddModel={() => navigate('/settings?section=providers&sources=1')}
            onRefreshModelList={onRefreshModelList}
          />
          </div>
        </div>

        {isGroup && currentSession && (
          <GroupSettingsPanel
            activeRuns={activeRuns}
            key={currentSession.id}
            running={loading}
            latestMessageId={currentSession.messages.at(-1)?.id}
            request={groupSettings}
            onHome={onGroupHome}
            onClose={closeGroupSettings}
            title={groupTitle}
            members={groupMembers}
            allAgents={allAgents}
            onMembersChange={onMembersChange}
            sessionId={currentSessionId}
            onClearMessages={onClearMessages}
            tools={<GroupWorkSettings
              onDismiss={closeGroupSettings}
              sessionId={currentSession.id}
              orchestration={orchestration}
              cwd={currentSession.cwd}
              onSaveCwd={onSaveGroupCwd}
              onOpenSchedules={() => onOpenGroupSchedules(currentSession.id, groupTitle)}
            />}
          />
        )}

      </div>
    </>
  );
}

/**
 * 消息加载中的骨架。
 *
 * 刻意做得**很轻**：几块低对比的灰条，没有动画、没有转圈。
 * 这里的目标不是「告诉用户正在加载」（那一瞬间的事），而是「不要在这一瞬间
 * 换一整屏内容」—— 早先这里渲染的是新建对话页，几十张场景卡片一闪而过，
 * 才是真正的干扰。灰条与消息气泡同宽同位，消息到位时视觉上是「填充」，
 * 不是「切换」。
 *
 * ⚠️ A24：骨架**贴底**排（`h-full justify-end`），不是从顶上往下排。
 *    聊天记录永远是「最后一条在底部」，骨架却堆在顶部 —— 切会话时用户先
 *    看到屏幕上方三根灰条，紧接着整页内容出现在底部，视觉上就是一次跳动。
 *    贴底之后，灰条与真实消息落在同一片区域，消息到位只是「灰条换成内容」，
 *    位置不变。
 */
function MessagesSkeleton() {
  return (
    <div
      data-messages-loading
      aria-hidden
      className="flex h-full flex-col justify-end gap-5"
      style={{ opacity: 0.55 }}
    >
      {[
        { side: 'left', w: '46%', h: 34 },
        { side: 'right', w: '32%', h: 34 },
        { side: 'left', w: '58%', h: 52 },
      ].map((row, i) => (
        <div
          key={i}
          className={`flex ${row.side === 'right' ? 'justify-end' : 'justify-start'}`}
        >
          <div
            className="rounded-xl"
            style={{
              width: row.w,
              height: row.h,
              backgroundColor: 'var(--tc-hover-chrome)',
            }}
          />
        </div>
      ))}
    </div>
  );
}
