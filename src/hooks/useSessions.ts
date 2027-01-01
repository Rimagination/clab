import { useState, useEffect, useCallback, useRef } from 'react';
import { Session, SessionSwitch, Message, PermissionMode } from '../types';
import { readHandoffPreview } from '../../shared/session-context';
import { conversationExcerpt } from '../../shared/conversation-preview';
import { api } from '../api';
import { saveSessionPermission } from '../lib/session-permissions';
import { restoreDraftSessions } from '../draftStorage';
import { isAssistantChat } from '../../shared/assistant-session';
import { DISCUSSION_SESSION_ID } from '../../shared/starter-group';
import { parseOrchestrationMode } from '../../shared/orchestration';

const STORAGE_KEYS = {
  sessionModels: 'sessionModels',
};
const JSON_REQUEST = { 'Content-Type': 'application/json' };
const INACTIVE_HISTORY_LIMIT = 5;
type ConversationFields = Partial<Pick<Session, 'title' | 'sidebarSection' | 'cwd' | 'pinned'>>;
type ConversationChange = { id: string; patch: Partial<Session> | null };

function refreshedMessages(session: Session, messages: Message[], sameController: boolean) {
  if (session.messages.some(m => m.isStreaming)) return session.messages;
  // The assistant polls for remote updates. An unchanged reply still owns its
  // one-use suggestion, which is intentionally absent from persisted messages.
  const live = session.messages.at(-1);
  const last = messages.at(-1);
  if (sameController && live?.suggestionRunId && last?.id === live.id && last.role === live.role) {
    return [...messages.slice(0, -1), { ...last, suggestionRunId: live.suggestionRunId }];
  }
  return messages;
}

async function sessionResult(response: Response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `会话操作失败（HTTP ${response.status}）`);
  return data;
}

/**
 * 解析 DB 里以 JSON 字符串存的群成员列表。
 * 数据可能是历史遗留的坏值（空串、非 JSON），所以整个解析过程要兜住，
 * 宁可退化成空数组也不要让会话列表整体加载失败。
 */
function parseSessionSwitches(raw: unknown): SessionSwitch[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || (row.kind !== 'model' && row.kind !== 'agent') ||
        typeof row.createdAt !== 'string') return [];
    return [{
      id: row.id,
      sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
      kind: row.kind,
      fromAgentId: typeof row.fromAgentId === 'string' ? row.fromAgentId : null,
      fromModel: typeof row.fromModel === 'string' ? row.fromModel : '',
      toAgentId: typeof row.toAgentId === 'string' ? row.toAgentId : null,
      toModel: typeof row.toModel === 'string' ? row.toModel : '',
      handoffPreview: readHandoffPreview(row.handoffPreview),
      handoffSummary: typeof row.handoffSummary === 'string' ? row.handoffSummary : undefined,
      createdAt: row.createdAt,
    }];
  });
}

function parseAgentIds(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const ids = parsed.filter((v): v is string => typeof v === 'string');
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

export function useSessions(discussionReady = false, announced?: string) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [discussionPending, setDiscussionPending] = useState(false);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [deletedInOtherWindow, setDeletedInOtherWindow] = useState<string | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const sessionSnapshot = useRef(sessions);
  const selectedId = useRef(currentSessionId);
  sessionSnapshot.current = sessions;
  selectedId.current = currentSessionId;
  
  // 每个会话的模型选择缓存
  const [sessionModels, setSessionModels] = useState<Record<string, string>>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.sessionModels);
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });

  // 获取当前会话
  const currentSession = sessions.find(s => s.id === currentSessionId);

  /** 已成功读取过消息的会话 id，用于去重。 */
  const attemptedLoads = useRef<Set<string>>(new Set());
  const messageRequests = useRef(new Map<string, AbortController>());
  const listRequest = useRef(0);
  const revision = useRef<string | undefined>(undefined);
  const [initialRevision, setInitialRevision] = useState<string>();
  const persistedIds = useRef(new Set<string>());
  const staleHistory = useRef(new Set<string>());
  const [listVersion, setListVersion] = useState(0);
  const [sessionsLoadFailed, setSessionsLoadFailed] = useState(false);
  const [messageLoadFailures, setMessageLoadFailures] = useState<ReadonlySet<string>>(() => new Set());

  const markMessageLoadFailed = useCallback((id: string, failed: boolean) => {
    setMessageLoadFailures(previous => {
      if (previous.has(id) === failed) return previous;
      const next = new Set(previous);
      if (failed) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  /**
   * 消息已成功加载的会话 id。
   *
   * 为什么要单独一个 state：`messages.length === 0` 无法区分
   * 「这个会话真的没有消息」和「消息还在路上」。前端曾用后者判断要不要
   * 显示新建对话页 —— 于是每次打开一个已有会话，先闪一屏「场景卡片 /
   * 新建对话」，等消息到了再切成聊天记录。用户报的「打开聊天记录屏闪」
   * 就是这一下。
   *
   * 对尚未收到消息的持久会话，拉过一轮之后才确认历史为空，等待期间显示骨架。
   */
  const [loadedSessions, setLoadedSessions] = useState<Set<string>>(() => new Set());

  // 只回收从数据库原样读回的数组。发送、流式更新和重试都会换数组，
  // 此后消息可能尚未落库，不能按会话 id 直接清空。
  const historyAccess = useRef(new WeakMap<Message[], number>()).current;
  useEffect(() => {
    const current = sessionSnapshot.current.find(s => s.id === currentSessionId);
    if (current && historyAccess.has(current.messages)) historyAccess.set(current.messages, performance.now());
    if (loadedSessions.size <= INACTIVE_HISTORY_LIMIT) return;
    const inactive = sessionSnapshot.current.filter(s =>
      s.id !== currentSessionId && !s.isLocal && historyAccess.has(s.messages) && !messageRequests.current.has(s.id));
    if (inactive.length <= INACTIVE_HISTORY_LIMIT) return;
    inactive.sort((a, b) => historyAccess.get(b.messages)! - historyAccess.get(a.messages)!);
    const oldest = inactive.slice(INACTIVE_HISTORY_LIMIT);
    const evicted = new Set(oldest.map(s => s.messages));
    for (const s of oldest) attemptedLoads.current.delete(s.id);
    setLoadedSessions(previous => {
      const next = new Set(previous);
      for (const s of oldest) next.delete(s.id);
      return next;
    });
    setSessions(previous => previous.map(s => evicted.has(s.messages)
      ? { ...s, preview: conversationExcerpt(s.messages.at(-1)?.content), messages: [], switches: [], clientActions: undefined }
      : s));
  }, [currentSessionId, loadedSessions, historyAccess]);

  const markLoaded = useCallback((sessionId: string) => {
    setLoadedSessions(prev => {
      if (prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.add(sessionId);
      return next;
    });
  }, []);

  const applyConversationChange = useCallback(({ id, patch }: ConversationChange) => {
    setSessions(previous => patch
      ? previous.map(session => session.id === id ? { ...session, ...patch } : session)
      : previous.filter(session => session.id !== id));
    if (!patch) {
      attemptedLoads.current.delete(id);
      messageRequests.current.get(id)?.abort();
      messageRequests.current.delete(id);
      markMessageLoadFailed(id, false);
      setLoadedSessions(previous => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }
  }, [markMessageLoadFailed]);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const connection = new BroadcastChannel('clab:conversation-changes');
    channel.current = connection;
    connection.onmessage = event => {
      const change = event.data as ConversationChange;
      applyConversationChange(change);
      if (!change.patch && selectedId.current === change.id) setDeletedInOtherWindow(change.id);
    };
    return () => { channel.current = null; connection.close(); };
  }, [applyConversationChange]);

  const publishConversationChange = useCallback((change: ConversationChange) => {
    applyConversationChange(change);
    channel.current?.postMessage(change);
  }, [applyConversationChange]);

  // 从 API 加载会话列表
  const loadList = useCallback(async (starterOnly: boolean, since?: string) => {
    const request = starterOnly || since ? listRequest.current : ++listRequest.current;
    if (!starterOnly && !since) revision.current = undefined;
    try {
      const res = await api.get('/api/sessions?includeArchived=1&includePreview=1' + (since ? '&since=' + encodeURIComponent(since) : ''));
      const data = await sessionResult(res);
      if (request !== listRequest.current || (since && since !== revision.current)) return true;
      if (!Array.isArray(data.sessions)) throw new Error('会话列表格式无效');
      
      {
        const rows = starterOnly ? data.sessions.filter((s: any) => s.id === DISCUSSION_SESSION_ID) : data.sessions;
        const loadedSessions: Session[] = rows.map((s: any) => ({
          id: s.id,
          title: s.title,
          clientSource: s.client_source || undefined,
          model: s.model,
          // 必须带上 agentId：会话列表头像、会话头部名称与在线状态、
          // 消息流里的 Agent 头像全靠它反查注册表。漏掉这一行会让
          // 整个 IM 身份层失效（头像退化成首字母、头部只剩标题）。
          agentId: s.agent_id ?? undefined,
          // 群聊三件套同样必须带上，否则刷新后群成员和编排模式全丢，
          // 群聊会退化成一个没有成员的普通会话。
          kind: s.kind === 'group' ? 'group' : 'direct',
          agentIds: parseAgentIds(s.agent_ids),
          orchestration: parseOrchestrationMode(s.orchestration),
          // P4：工作目录与场景绑定必须一并还原，否则刷新后 cwd 丢失、
          // 场景标签消失（这正是 P4-1 要修的问题）。
          cwd: s.cwd ?? undefined,
          // A62：思考强度档位。刷新后必须还原，否则用户每次重开
          // 都得重新选一遍档位（那等于这个设置不存在）
          reasoningEffort: s.reasoning_effort ?? undefined,
          // A123：权限档位必须一并还原。漏掉这一行的后果不是「界面少个字段」，
          // 而是芯片显示的值和发出去的值来自两个地方 —— 用户选了全放行、
          // 下一轮还在弹窗问授权，而且重启后看起来还是「全放行」。
          permissionMode: s.permission_mode ?? undefined,
          scenarioId: s.scenario_id ?? undefined,
          systemPrompt: s.system_prompt ?? undefined,
          groupMemory: s.kind === 'group' ? s.group_memory ?? undefined : undefined,
          groupReplyOwner: s.kind === 'group' ? s.group_reply_owner ?? undefined : undefined,
          groupAutoReview: s.kind === 'group' && s.group_auto_review === 1,
          // 置顶是持久状态，刷新后必须还原，否则「钉住的会话」每次重开都掉下来
          pinned: s.pinned === 1 || s.pinned === true,
          archivedAt: s.archived_at || undefined,
          sidebarSection: s.sidebar_section || undefined,
          messageCount: s.messageCount ?? undefined,
          preview: s.preview ?? undefined,
          previewFailure: s.previewFailure,
          pausedMessageId: s.paused_message_id ?? null,
          // A117：所属项目。漏掉这一行，项目视图按 project_id 分会话会
          // 一个都分不出来（全部落到「未归属」），而列表页看起来完全正常 ——
          // 是那种「只有一个页面空着」的静默失效。
          projectId: s.project_id ?? undefined,
          createdAt: new Date(s.created_at),
          updatedAt: s.updated_at ? new Date(s.updated_at) : undefined,
          messages: [],
          switches: [],
        }));
        if (since) {
          // Keep drafts, the selection and live turn state. Only reload a history
          // when it is opened, and keep the previous bubbles until it arrives.
          const incoming = new Map(loadedSessions.map(s => [s.id, s]));
          const removed = new Set<string>(Array.isArray(data.removedIds) ? data.removedIds
            : [...persistedIds.current].filter(id => !incoming.has(id)));
          const previous = new Map(sessionSnapshot.current.map(s => [s.id, s]));
          for (const id of removed) {
            persistedIds.current.delete(id);
            staleHistory.current.delete(id);
            if (previous.get(id)?.isLocal) { removed.delete(id); continue; }
            messageRequests.current.get(id)?.abort();
            messageRequests.current.delete(id);
            attemptedLoads.current.delete(id);
            if (id === selectedId.current) setDeletedInOtherWindow(id);
          }
          if (removed.size) {
            setLoadedSessions(old => new Set([...old].filter(id => !removed.has(id))));
            setMessageLoadFailures(old => new Set([...old].filter(id => !removed.has(id))));
          }
          for (const row of rows) {
            persistedIds.current.add(row.id);
            const old = previous.get(row.id);
            if (!old || old.isLocal || old.messages.some(m => m.isStreaming)) continue;
            if (old.messages.length !== row.messageCount || old.messages.at(-1)?.id !== (row.last_message_id ?? undefined)
              || old.agentId !== (row.agent_id ?? undefined) || old.model !== row.model
              || old.clientSource !== (row.client_source ?? undefined) || old.archivedAt !== (row.archived_at ?? undefined)
              || (row.client_source && old.updatedAt?.getTime() !== Date.parse(row.updated_at))) {
              staleHistory.current.add(row.id);
            }
          }
          revision.current = data.sessionRevision;
          if (!incoming.size && !removed.size) return true;
          setSessions(old => {
            const remaining = new Map(incoming);
            const next = old.filter(s => !removed.has(s.id) || s.isLocal).map(s => {
              const row = remaining.get(s.id);
              remaining.delete(s.id);
              if (!row || s.isLocal || s.messages.some(m => m.isStreaming)) return s;
              return { ...s, ...row, messages: s.messages, switches: s.switches };
            });
            return [...remaining.values(), ...next];
          });
          setListVersion(version => version + 1);
          return true;
        }
        setDiscussionPending(data.discussionPending === true);
        if (starterOnly) {
          // A late probe must not reset loaded histories, active streams or local drafts.
          const starter = loadedSessions[0];
          if (starter) setSessions(previous => previous.some(s => s.id === starter.id) ? previous : [starter, ...previous]);
          return true;
        }
        const restored = restoreDraftSessions(loadedSessions);
        persistedIds.current = new Set(loadedSessions.map(s => s.id));
        staleHistory.current.clear();
        revision.current = data.sessionRevision;
        setInitialRevision(data.sessionRevision);
        // An active reply isn't in the database yet. Keep its stream target
        // when a background list refresh replaces the session metadata.
        setSessions(previous => {
          const live = new Map(previous.filter(s => s.messages.some(m => m.isStreaming)).map(s => [s.id, s]));
          if (!live.size) return restored;
          const next = restored.map(s => {
            const current = live.get(s.id);
            live.delete(s.id);
            return current ? { ...s, messages: current.messages, switches: current.switches } : s;
          });
          return [...live.values(), ...next];
        });
        attemptedLoads.current.clear();
        for (const controller of messageRequests.current.values()) controller.abort();
        messageRequests.current.clear();
        setLoadedSessions(new Set());
        setMessageLoadFailures(new Set());
        setSessionsLoadFailed(false);
        setListVersion(version => version + 1);
        return true;
      }
    } catch (error) {
      if (!starterOnly && !since && request === listRequest.current) setSessionsLoadFailed(true);
      console.error('Failed to fetch sessions:', error);
      return false;
    }
  }, []);
  const fetchSessions = useCallback(() => loadList(false), [loadList]);
  // The first sidebar poll may finish before the initial list. Reconcile once
  // both have arrived, then only when the existing sidebar poll reports news.
  useEffect(() => {
    if (!initialRevision || !announced) return;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const sync = async () => {
      const since = revision.current;
      if (!since || since === announced) return;
      if (!await loadList(false, since) && !disposed) retry = setTimeout(sync, 5000);
    };
    void sync();
    return () => { disposed = true; clearTimeout(retry); };
  }, [initialRevision, announced, loadList]);
  useEffect(() => {
    if (discussionPending && discussionReady) void loadList(true);
  }, [discussionPending, discussionReady, loadList]);

  // 加载单个会话的消息
  //
  // ★ 这里必须容忍 404：从通讯录发起的会话是**纯本地对象**（App.tsx 里用
  //   uuidv4() 造的），只有等首条消息发出、后端按同一个 id 落库之后才存在。
  //   在那之前切到该会话，GET 必然 404。这属于正常时序，不是错误 ——
  //   以前没判断 res.ok，于是每次发起新对话控制台都会多一条红色 404，
  //   把真正需要关注的报错淹没掉。
  const loadSessionMessages = useCallback(async (sessionId: string, refresh = false) => {
    const local = sessionSnapshot.current.find(session => session.id === sessionId);
    if (local?.isLocal) return local.messages;
    const previous = messageRequests.current.get(sessionId);
    if (!refresh && (attemptedLoads.current.has(sessionId) || previous)) return;
    previous?.abort();
    const controller = new AbortController();
    messageRequests.current.set(sessionId, controller);

    try {
      const res = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        signal: controller.signal, headers: { 'X-Clab-Prefer-Blocks': '1', 'X-Clab-Defer-Tool-Output': '1' },
      });
      const data = await sessionResult(res);
      if (controller.signal.aborted) return;
      if (!Array.isArray(data.messages)) throw new Error('会话消息格式无效');

      {
        const messages: Message[] = data.messages.map((m: any) => {
          // Earlier versions persisted group steering as a Clab note. Only
          // reinterpret the exact generated form, leaving the archive untouched.
          const prefix = '本轮补充要求\n';
          const note = m.blocks?.[0];
          if (m.role === 'assistant' && !m.author_agent_id && m.blocks?.length === 1 &&
              note?.type === 'note' && note.speaker === 'clab' && note.text === m.content && m.content?.startsWith(prefix)) {
            return { id: m.id, role: 'user', content: m.content.slice(prefix.length), timestamp: new Date(m.created_at) };
          }
          return {
            id: m.id,
            role: m.role,
            content: m.content,
            clientSource: m.client_source || undefined,
            model: m.model,
            providerReceipt: m.providerReceipt,
            // 群聊里这句话是哪个 Agent 说的，前端据此渲染独立气泡
            agentId: m.author_agent_id ?? undefined,
            assistantName: m.assistant_name ?? undefined,
            timestamp: new Date(m.created_at),
            toolCalls: m.tool_calls || undefined,
            // 有序块序列（E2）。新消息只有它，老消息为 undefined → 渲染层退回旧字段
            blocks: Array.isArray(m.blocks) && m.blocks.length > 0 ? m.blocks : undefined,
            kbRefs: Array.isArray(m.kbRefs) ? m.kbRefs : undefined,
            // P4-4：生图消息的图片块。后端已解析成数组；这里再兜一层，
            // 只有确实是数组且非空才带上（坏值不该让整条消息渲染失败）
            images: Array.isArray(m.images) && m.images.length > 0 ? m.images : undefined,
            // P6 成本统计：库里有才带。老消息这三列是 NULL，还原成 undefined，
            // 前端据此不渲染统计行 —— 而不是显示 0 秒 / $0 冒充「这次没花钱」
            durationMs: typeof m.duration_ms === 'number' ? m.duration_ms : undefined,
            cost: typeof m.cost === 'number' ? m.cost : undefined,
            tokensPerSecond: typeof m.tokensPerSecond === 'number' ? m.tokensPerSecond : undefined,
            tokens: typeof m.tokens === 'number' ? m.tokens : undefined,
            note: m.note || (m.role === 'assistant' && !m.author_agent_id && m.blocks?.[0]?.type === 'note') || undefined,
          };
        });

        const switches = parseSessionSwitches(data.switches);
        const assistant = isAssistantChat(sessionId) ? data.session : null;
        const last = messages.at(-1);
        // 失败和纯图片消息的侧栏提示依赖完整的最后一条消息。
        if (!assistant && last && !last.blocks?.some(b => b.type === 'error') && (last.content || !last.images?.length)) {
          historyAccess.set(messages, performance.now());
        }
        if (assistant) setSessionModels(prev => prev[sessionId] === assistant.model
          ? prev : { ...prev, [sessionId]: assistant.model });
        setSessions(prev => prev.map(s =>
          s.id === sessionId
            ? {
                ...s,
                ...(assistant && { agentId: assistant.agent_id ?? undefined, model: assistant.model,
                  permissionMode: assistant.permission_mode ?? undefined, cwd: assistant.cwd ?? undefined }),
                messages: refreshedMessages(s, messages,
                  !!assistant && assistant.agent_id === s.agentId && assistant.model === s.model),
                switches,
                clientActions: data.clientActions,
                messageCount: messages.length,
                preview: undefined, previewFailure: undefined,
                pausedMessageId: data.session?.paused_message_id ?? null,
                // A100：后端算好的「上一轮没有产出回复」。只在拿到响应时更新，
                // 不做本地推断 —— 前端看不到别的标签页是否正在跑这一轮。
                dangling: data.dangling ?? null,
              }
            : s
        ));
        attemptedLoads.current.add(sessionId);
        staleHistory.current.delete(sessionId);
        markMessageLoadFailed(sessionId, false);
        markLoaded(sessionId);
        return messages;
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      attemptedLoads.current.delete(sessionId);
      markMessageLoadFailed(sessionId, true);
      console.error('Failed to load session messages:', error);
    } finally {
      if (messageRequests.current.get(sessionId) === controller) messageRequests.current.delete(sessionId);
    }
  }, [historyAccess, markLoaded, markMessageLoadFailed]);

  const saveConversation = useCallback(async (id: string, fields: ConversationFields, archived?: boolean) => {
    const target = sessionSnapshot.current.find(session => session.id === id);
    if (!target) throw new Error('会话不存在');
    const url = `/api/sessions/${encodeURIComponent(id)}${archived === undefined ? '' : '/archive'}`;
    const request = { headers: JSON_REQUEST, body: JSON.stringify(archived === undefined ? fields : { archived }) };
    let response = await api.patch(url, request);
    let created = false;
    if (response.status === 404 && target.isLocal) {
      const { title, model, agentId, kind, agentIds, orchestration, cwd, reasoningEffort,
        scenarioId, systemPrompt, permissionMode, sidebarSection, pinned } = { ...target, ...fields };
      response = await api.post('/api/sessions', {
        headers: JSON_REQUEST,
        body: JSON.stringify({ id, title, model, agentId, kind, agentIds, orchestration, cwd, reasoningEffort,
          scenarioId, systemPrompt, permissionMode, sidebarSection, pinned, archived }),
      });
      created = response.ok;
      if (response.status === 409) response = await api.patch(url, request);
    }
    const data = await sessionResult(response);
    const patch: Partial<Session> = { ...fields, isLocal: undefined };
    if (archived !== undefined) patch.archivedAt = (created ? data.session.archived_at : data.archivedAt) || undefined;
    if (created || fields.cwd !== undefined) patch.projectId = (created ? data.session.project_id : data.projectId) || undefined;
    if (fields.sidebarSection === '') patch.sidebarSection = undefined;
    if (fields.cwd === '') patch.cwd = undefined;
    publishConversationChange({ id, patch });
  }, [publishConversationChange]);

  const deleteSession = useCallback(async (sessionId: string, nativeTarget?: string) => {
    const endpoint = `/api/sessions/${encodeURIComponent(sessionId)}`;
    const response = nativeTarget ? await api.delete(endpoint + '/native', { headers: { 'x-clab-native-session': nativeTarget } })
      : await api.delete(endpoint);
    const result = response.status !== 404 || nativeTarget ? await sessionResult(response) : {};
    const deletedLibraryKeys: string[] = result.deletedLibraryKeys ?? [];
    publishConversationChange({ id: sessionId, patch: null });
    if (selectedId.current !== sessionId) return { navigateTo: null, deletedLibraryKeys };

    const next = sessionSnapshot.current.find(session => session.id !== sessionId && !session.archivedAt);
    setCurrentSessionId(next?.id ?? null);
    return { navigateTo: next ? `/chat/${encodeURIComponent(next.id)}` : '/', deletedLibraryKeys };
  }, [publishConversationChange]);

  /**
   * 清空聊天记录，**保留会话**（P7 群设置「删除聊天记录」）。
   *
   * 与 deleteSession 的分工见 server 的 DELETE /api/sessions/:id/messages 注释。
   * 本地只把内存里的 messages 清空，不重新拉取 —— 后端已经删干净了，
   * 再拉一次只会得到同样的空数组，白费一次往返。
   *
   * **不要**顺手 `attemptedLoads.current.delete(sessionId)`（这里踩过）：
   * 「加载消息」的 effect 依赖 `sessions`，而清空本身就改了 `sessions`，
   * 于是 effect 会立刻再跑一遍；此时 `messages.length === 0` 正好满足它的
   * 触发条件，标记一被收回就会**马上重新 GET** 一次。后端真删干净时它只是
   * 白跑一趟，但只要消息还能被取回来（离线缓存 / 接口还没提交 / 验证夹具），
   * 用户就会看到「确认删除 → 消息全回来了」。
   * 保留标记 = 清空后界面就停在新对话态，这是用户点「删除」时预期的结果。
   */
  const clearSessionMessages = useCallback(
    async (sessionId: string): Promise<number> => {
      try {
        const res = await api.delete(`/api/sessions/${sessionId}/messages`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const deleted: number = typeof data.deleted === 'number' ? data.deleted : 0;
        setSessions(prev =>
          prev.map(s => (s.id === sessionId ? { ...s, messages: [], switches: [], messageCount: 0, preview: undefined, previewFailure: undefined } : s))
        );
        // 清空是**已拉取**状态下的空，不是「还在路上」——
        // 不标记的话界面会退回骨架屏，等一个不会来的加载
        markLoaded(sessionId);
        return deleted;
      } catch (error) {
        console.error('Failed to clear session messages:', error);
        return -1;
      }
    },
    [markLoaded]
  );

  // 保存每个会话的模型选择到 localStorage
  const updateSessionModel = useCallback((sessionId: string, modelId: string) => {
    setSessionModels(prev => {
      const updated = { ...prev, [sessionId]: modelId };
      localStorage.setItem(STORAGE_KEYS.sessionModels, JSON.stringify(updated));
      return updated;
    });
    setSessions(prev => prev.map(s => 
      s.id === sessionId ? { ...s, model: modelId } : s
    ));
  }, []);

  const addSessionSwitch = useCallback((sessionId: string, event: SessionSwitch) => {
    setSessions(prev => prev.map(session => {
      if (session.id !== sessionId) return session;
      const existing = session.switches ?? [];
      if (existing.some(item => item.id === event.id)) return session;
      return {
        ...session,
        switches: [...existing, event].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      };
    }));
  }, []);

  // 添加新会话
  const addSession = useCallback((session: Session) => {
    setSessions(prev => [session, ...prev]);
    setCurrentSessionId(session.id);
  }, []);

  // 更新会话
  const updateSession = useCallback((sessionId: string, updates: Partial<Session>) => {
    setSessions(prev => prev.map(s => 
      s.id === sessionId ? { ...s, ...updates } : s
    ));
  }, []);

  // 更新会话消息
  const updateSessionMessages = useCallback((sessionId: string, updater: (messages: Message[]) => Message[]) => {
    setSessions(prev => prev.map(s => 
      s.id === sessionId ? { ...s, messages: updater(s.messages) } : s
    ));
  }, []);

  /**
   * 置顶 / 取消置顶（消息列表右键菜单）。
   *
   * 乐观更新：先改本地让列表立刻重排，再落库。置顶是个「点了就该立刻看到」
   * 的动作，等一个来回的网络再重排会明显发木。
   *
   * 失败时回滚，但 **404 不算失败** —— 从通讯录发起、还没发首条消息的会话
   * 是纯本地对象，后端根本没有这条记录，此时 PATCH 必然 404。
   * 本地置顶状态先留着，等首条消息落库后由后续 PATCH 补上。
   */
  const setSessionPinned = useCallback(
    async (sessionId: string, pinned: boolean) => {
      const prev = sessionSnapshot.current.find(s => s.id === sessionId)?.pinned ?? false;
      setSessions(p => p.map(s => (s.id === sessionId ? { ...s, pinned } : s)));

      try {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned }),
        });
        if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      } catch (error) {
        console.warn('[Sessions] 置顶落库失败，已回滚:', error);
        setSessions(p => p.map(s => (s.id === sessionId ? { ...s, pinned: prev } : s)));
      }
    },
    []
  );

  /**
   * A62：改会话的思考强度档位（输入框里那颗下拉）。
   *
   * 与 setSessionPinned 同构：先本地改（界面立刻响应），再 PATCH 落库，
   * 失败回滚。**不静默失败** —— 用户改了档位、下一轮却没生效，
   * 比报错更难查。
   *
   * `value` 传 `''` 表示「回到 CLI 自己的默认」，后端把它存成 NULL。
   * 本地空壳会话（isLocal，还没落库）不发请求：值留在内存里，
   * 首条消息发出时由 /api/chat 一次性带过去。
   */
  const setSessionReasoningEffort = useCallback(
    async (sessionId: string, value: string) => {
      const target = sessionSnapshot.current.find(s => s.id === sessionId);
      const prev = target?.reasoningEffort;
      setSessions(p => p.map(s => (s.id === sessionId ? { ...s, reasoningEffort: value } : s)));

      if (target?.isLocal) return;

      try {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reasoningEffort: value || null }),
        });
        if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      } catch (error) {
        console.warn('[Sessions] 思考强度落库失败，已回滚:', error);
        setSessions(p => p.map(s => (s.id === sessionId ? { ...s, reasoningEffort: prev } : s)));
      }
    },
    []
  );

  // 本地空会话仍由首条消息落库。已有会话按点击顺序保存，失败回到最后成功的档位。
  const setSessionPermissionMode = useCallback(
    async (sessionId: string, value: PermissionMode) => {
      const target = sessionSnapshot.current.find(s => s.id === sessionId);
      if (!target) return;
      const show = (permissionMode?: PermissionMode) => setSessions(previous =>
        previous.map(s => s.id === sessionId ? { ...s, permissionMode } : s)
      );
      show(value);
      return saveSessionPermission(sessionId, target.permissionMode, value, async () => {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: JSON_REQUEST,
          body: JSON.stringify({ permissionMode: value }),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
      }, show, target.isLocal);
    },
    []
  );

  /**
   * A63：改会话的工作目录（会话栏头的工作区徽标）。
   *
   * 已建会话以主机保存成功为准，空串解绑。保存失败由设置入口显示错误。
   *
   * 本地空壳会话（isLocal，还没落库）不发请求：值留在内存里，首条消息
   * 发出时由 /api/chat 一次性带过去。
   */
  const setSessionCwd = useCallback(
    async (sessionId: string, value: string) => {
      const target = sessionSnapshot.current.find(s => s.id === sessionId);
      let projectId: string | undefined;
      if (!target?.isLocal) {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: value }),
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error || `保存工作目录失败（${res.status}）`);
        projectId = result.projectId ?? undefined;
      }
      setSessions(p => p.map(s => s.id === sessionId ? { ...s, cwd: value || undefined, projectId } : s));
    },
    []
  );

  // 当切换会话时，加载该会话的消息
  const needsMessages = !!currentSession && !currentSession.isLocal && currentSession.messages.length === 0;
  useEffect(() => {
    if (!currentSessionId) return;
    if (staleHistory.current.has(currentSessionId)) void loadSessionMessages(currentSessionId, true);
    else if (needsMessages) void loadSessionMessages(currentSessionId);
  }, [currentSessionId, needsMessages, listVersion, loadSessionMessages]);

  /**
   * 会话已有可显示的消息，或已确认历史为空。
   *
   * 首轮消息通过发送流进入内存，临时会话落库后仍然可以直接显示。
   * 未落库的空白会话也可以直接显示新建页。
   */
  const isMessagesLoaded = useCallback(
    (sessionId: string | null | undefined): boolean => {
      if (!sessionId) return false;
      const session = sessionSnapshot.current.find(s => s.id === sessionId);
      if (session?.isLocal || session?.messages.length) return true;
      return loadedSessions.has(sessionId);
    },
    [loadedSessions]
  );

  return {
    sessions,
    setSessions,
    currentSessionId,
    setCurrentSessionId,
    currentSession,
    deletedInOtherWindow,
    sessionModels,
    fetchSessions,
    sessionsLoadFailed,
    loadSessionMessages,
    messageLoadFailures,
    isMessagesLoaded,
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
  };
}
