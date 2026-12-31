/**
 * 「我的助理」调用 Clab 的宿主受控能力。
 *
 * 只服务本机 clab MCP 子进程：挂载在 `/api` 之外的专用回环路径，独立校验
 * 回环地址 + 每进程随机控制令牌，不依赖全局本机 token，也不提供任意 SQL /
 * 任意文件 / 权限提权入口。每条能力都复用现有业务约束：
 *   - 扩展差异只应用 new / updated；conflict 与 gone 留给用户决定；
 *   - 新建会话只建一对一会话，权限档由会话默认值决定，不能由助理指定；
 *   - 后台首条消息走与输入框相同的 /api/chat 链路（权限、落库、执行一致）。
 */
import type { Express, RequestHandler, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import {
  createSession,
  sessionChanges,
  deleteSession,
  getMessagesBySession,
  getSession,
  getLatestSessionRun,
  getSessionsWithMessageCounts,
  type DbSession,
} from '../db.js';
import { registry } from '../agents/registry.js';
import { loadHiddenAgentIds } from '../agents/hiddenAgents.js';
import { applyDrift, scanDrift, type DriftApplyResult } from '../extensions/drift.js';
import { validateDirectory } from '../workspaceDir.js';
import { resolveModelForAgent } from '../model-routing.js';
import { projectIdForCwd } from '../project-ownership.js';
import { deliveryExcerpt } from '../delivery-context.js';
import { isSessionWorkActive, runHub } from '../run-hub.js';
import { registerAssistantTaskRoutes } from '../assistant/task-tree.js';
import { collectedDelegation, trackDelegation } from '../assistant/personal.js';
import { noteCollected } from '../assistant/auto-review.js';
import { deliverConversationTurn } from '../conversation-turn.js';
import { AUTO_SESSION_TITLE } from '../../shared/session-title.js';
import { errorTextOfBlocks, textOfBlocks, type Block } from '../../shared/blocks.js';
import {
  CLAB_CALLER_SESSION_HEADER,
  CLAB_CONTROL_BASE_PATH,
  CLAB_CONTROL_TOKEN_HEADER,
} from '../../shared/assistant-control.js';
import { ASSISTANT_SESSION_ID, isAssistantChat } from '../../shared/assistant-session.js';
import {
  getAssistantControlHost,
  verifyAssistantControlToken,
  verifyCallerToken,
} from '../assistant-control.js';
import { delegationDepth, MAX_DELEGATION_DEPTH, relatedSessionIds, setDelegationLink } from '../assistant/session-links.js';
import { assistantScope, delegationMode, permitMember, refreshAllowance, routeAssistant } from '../assistant/routing.js';
import { currentPolicy } from '../assistant/policy.js';
import {
  askCaller,
  canPeerAccessSession,
  hasPendingQuestionsFrom,
  MessagingError,
  pendingQuestionsFrom,
  sendSessionMessage,
} from '../assistant/messaging.js';

const LOOPBACK_SOCKETS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

interface ControlCaller {
  sessionId: string;
  master: boolean;
  isAdmin: boolean;
}

const requireAssistantControl: RequestHandler = (req, res, next) => {
  if (
    !LOOPBACK_SOCKETS.has(req.socket.remoteAddress ?? '') ||
    !LOOPBACK_HOSTS.has(req.hostname) ||
    ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site') ?? '')
  ) {
    return res.status(403).json({ error: '仅限本机助理调用' });
  }
  const rawToken = req.header(CLAB_CONTROL_TOKEN_HEADER);
  const rawSession = req.header(CLAB_CALLER_SESSION_HEADER)?.trim();
  if (!verifyCallerToken(rawToken, rawSession)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const master = verifyAssistantControlToken(rawToken);
  const sessionId = rawSession || ASSISTANT_SESSION_ID;
  res.locals.clabCaller = { sessionId, master, isAdmin: master || sessionId === ASSISTANT_SESSION_ID } satisfies ControlCaller;
  res.set('Cache-Control', 'no-store');
  next();
};

function callerOf(res: Response): ControlCaller {
  return res.locals.clabCaller as ControlCaller;
}

function sendError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof MessagingError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error(`[AssistantControl] ${fallback}:`, error);
  res.status(500).json({ error: fallback });
}

function parseJsonColumn(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sessionSummary(session: DbSession & { messageCount?: number }) {
  return {
    id: session.id,
    title: session.title,
    kind: session.kind,
    agentId: session.agent_id,
    agentIds: parseJsonColumn(session.agent_ids),
    cwd: session.cwd,
    updatedAt: session.updated_at,
    messageCount: session.messageCount ?? 0,
    running: isSessionWorkActive(session.id),
  };
}

function parseDriftEntries(raw: unknown): {
  error?: string;
  entries?: Array<{ kind: 'skill' | 'mcp'; name: string }>;
} {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'entries 必须是非空数组' };
  if (raw.length > 200) return { error: '一次最多同步 200 条' };
  const entries: Array<{ kind: 'skill' | 'mcp'; name: string }> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { error: '条目格式不正确' };
    const row = item as Record<string, unknown>;
    const kind = row.kind === 'skill' || row.kind === 'mcp' ? row.kind : null;
    if (!kind) return { error: `kind 只能是 skill 或 mcp：${String(row.kind)}` };
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (!name) return { error: 'name 不能为空' };
    if (name.length > 200) return { error: 'name 过长' };
    const key = `${kind}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ kind, name });
  }
  return { entries };
}

export function registerAssistantControlRoutes(app: Express): void {
  registerAssistantTaskRoutes(app);
  app.use(CLAB_CONTROL_BASE_PATH, requireAssistantControl);
  app.use(CLAB_CONTROL_BASE_PATH, (req,res,next)=>{
    const p=currentPolicy();
    if (p && assistantScope(callerOf(res).sessionId)) {
      if (!p.delegate) return res.status(403).json({error:'已关闭助理委派。'});
      if (req.path==='/extensions/apply' && p.auto) return res.status(403).json({error:'自动选择模式下，请在 Clab 内手动确认扩展变更。'});
    }
    next();
  });

  app.get(`${CLAB_CONTROL_BASE_PATH}/extensions/drift`, (_req, res) => {
    if (!callerOf(res).isAdmin) return res.status(403).json({ error: '扩展变化管理只对主控助理开放' });
    try {
      res.json(scanDrift());
    } catch (error) {
      console.error('[AssistantControl] 扫描扩展变化失败:', error);
      res.status(500).json({ error: '扫描扩展变化失败' });
    }
  });

  app.post(`${CLAB_CONTROL_BASE_PATH}/extensions/apply`, (req, res) => {
    if (!callerOf(res).isAdmin) return res.status(403).json({ error: '扩展变化管理只对主控助理开放' });
    const parsed = parseDriftEntries((req.body ?? {}).entries);
    if (parsed.error || !parsed.entries) {
      return res.status(400).json({ error: parsed.error });
    }
    try {
      const report = scanDrift();
      const current = new Map(report.entries.map(entry => [`${entry.kind}:${entry.name}`, entry]));
      const safe: Array<{ kind: 'skill' | 'mcp'; name: string }> = [];
      const skipped: Array<{
        kind: 'skill' | 'mcp';
        name: string;
        reason: 'not-found' | 'conflict' | 'gone';
      }> = [];
      for (const entry of parsed.entries) {
        const now = current.get(`${entry.kind}:${entry.name}`);
        if (!now) {
          skipped.push({ ...entry, reason: 'not-found' });
        } else if (now.state === 'conflict' || now.state === 'gone') {
          skipped.push({ ...entry, reason: now.state });
        } else {
          safe.push(entry);
        }
      }
      if (safe.length === 0) {
        return res.json({ results: [] as DriftApplyResult[], skipped, report });
      }
      const applied = applyDrift(safe);
      res.json({ results: applied.results, skipped, report: applied.report });
    } catch (error) {
      console.error('[AssistantControl] 同步扩展失败:', error);
      res.status(500).json({ error: '同步扩展失败' });
    }
  });

  app.get(`${CLAB_CONTROL_BASE_PATH}/agents`, (_req, res) => {
    try {
      registry.ensureProbedInBackground();
      const hidden = new Set(loadHiddenAgentIds());
      const caller=callerOf(res).sessionId;
      const level=delegationMode(caller);
      const agents = registry.list()
        .filter(agent => agent.capabilities.includes('chat') && !hidden.has(agent.id))
        .filter(agent => !level || !permitMember(agent.id,level,true))
        .map(agent => ({
          id: agent.id,
          name: agent.name,
          kind: agent.kind,
          description: agent.description ?? null,
          availability: agent.status.availability,
          message: agent.status.message ?? agent.status.statusSummary ?? null,
        }));
      res.json({ agents });
    } catch (error) {
      console.error('[AssistantControl] 读取 Agent 列表失败:', error);
      res.status(500).json({ error: '读取 Agent 列表失败' });
    }
  });

  app.get(`${CLAB_CONTROL_BASE_PATH}/sessions`, (req, res) => {
    let limit = 30;
    if (req.query.limit !== undefined) {
      const raw = req.query.limit;
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
        return res.status(400).json({ error: 'limit 必须是 1 到 100 的整数' });
      }
      limit = Number(raw);
      if (limit < 1 || limit > 100) {
        return res.status(400).json({ error: 'limit 必须是 1 到 100 的整数' });
      }
    }
    try {
      const caller = callerOf(res);
      const all = getSessionsWithMessageCounts(false);
      const visible = caller.isAdmin
        ? all
        : all.filter(session => relatedSessionIds(caller.sessionId).includes(session.id));
      res.json({ sessions: visible.slice(0, limit).map(sessionSummary) });
    } catch (error) {
      console.error('[AssistantControl] 读取会话列表失败:', error);
      res.status(500).json({ error: '读取会话列表失败' });
    }
  });

  app.get(`${CLAB_CONTROL_BASE_PATH}/sessions/:id/result`, async (req, res) => {
    const sessionId = String(req.params.id ?? '').trim();
    if (!sessionId || sessionId.length > 128) {
      return res.status(400).json({ error: 'id 必须是非空且不超过 128 字符的字符串' });
    }
    const parseBoundedInt = (raw: unknown, min: number, max: number): number | undefined | null => {
      if (raw === undefined) return undefined;
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
      const value = Number(raw);
      return value >= min && value <= max ? value : null;
    };
    const waitSecondsRaw = parseBoundedInt(req.query.waitSeconds, 0, 20);
    if (waitSecondsRaw === null) return res.status(400).json({ error: 'waitSeconds 必须是 0 到 20 的整数' });
    const waitSeconds = waitSecondsRaw ?? 0;
    const maxCharsRaw = parseBoundedInt(req.query.maxChars, 200, 50000);
    if (maxCharsRaw === null) return res.status(400).json({ error: 'maxChars 必须是 200 到 50000 的整数' });
    const maxChars = maxCharsRaw ?? 4000;
    const offset = parseBoundedInt(req.query.offset, 0, Number.MAX_SAFE_INTEGER);
    const replyId = req.query.replyId;
    if (offset === null || (offset !== undefined && !replyId) ||
        (replyId !== undefined && (typeof replyId !== 'string' || !replyId.trim() || replyId.length > 128)))
      return res.status(400).json({ error: '读取指定位置需要有效的回复编号和非负整数偏移量。' });

    try {
      if (!getSession(sessionId)) return res.status(404).json({ error: '会话不存在' });
      const caller = callerOf(res);
      if (!caller.isAdmin && sessionId !== caller.sessionId && !canPeerAccessSession(caller.sessionId, sessionId)) {
        return res.status(403).json({ error: '成员会话只能读取自身或直接下级会话的结果' });
      }

      const snapshot = () => {
        const session = getSession(sessionId)!;
        const messages = getMessagesBySession(sessionId);
        let lastUserIdx = -1;
        let lastAssistantIdx = -1;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (lastUserIdx < 0 && messages[i].role === 'user') lastUserIdx = i;
          if (lastAssistantIdx < 0 && messages[i].role === 'assistant') lastAssistantIdx = i;
          if (lastUserIdx >= 0 && lastAssistantIdx >= 0) break;
        }
        const lastUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined;
        const lastAssistant = lastAssistantIdx >= 0 ? messages[lastAssistantIdx] : undefined;
        const running = isSessionWorkActive(sessionId);
        const lastRun = getLatestSessionRun(sessionId);

        let reply: Record<string, unknown> | null = null;
        if (lastAssistant) {
          let blocks: Block[] | null = null;
          if (lastAssistant.blocks) {
            try {
              const parsed: unknown = JSON.parse(lastAssistant.blocks);
              if (Array.isArray(parsed)) blocks = parsed as Block[];
            } catch { /* 老消息无有效 blocks 时退回 content */ }
          }
          const text = (blocks ? textOfBlocks(blocks) : '') || lastAssistant.content || (blocks ? errorTextOfBlocks(blocks) : '');
          const errors = blocks
            ? blocks.flatMap(block => block.type === 'error' && block.message ? [block.message] : [])
            : [];
          const unchanged = offset === undefined && lastAssistant.id === replyId;
          // Only the current authorized result can be paged. Never use a
          // client-supplied reply ID to look up a different turn or session.
          let end = Math.min(text.length, (offset ?? 0) + maxChars);
          if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
          const body = unchanged ? '' : offset !== undefined || maxCharsRaw !== undefined
            ? text.slice(offset ?? 0, end)
            : deliveryExcerpt(text, lastUser?.content ?? '', 1200, maxChars);
          reply = {
            id: lastAssistant.id,
            authorAgentId: lastAssistant.author_agent_id,
            model: lastAssistant.model,
            createdAt: lastAssistant.created_at,
            durationMs: lastAssistant.duration_ms,
            afterLastUser: lastAssistantIdx > lastUserIdx,
            text: body, length: text.length,
            unchanged,
            truncated: !unchanged && (offset !== undefined ? end < text.length : body !== text),
            nextOffset: unchanged ? undefined : offset !== undefined || maxCharsRaw !== undefined
              ? end < text.length ? end : undefined : body !== text ? 0 : undefined,
            errors,
          };
        }

        return {
          session: sessionSummary({ ...session, messageCount: messages.length }),
          running,
          lastRunStatus: running ? 'running' : lastRun?.status ?? null,
          lastRunStartedAt: lastRun?.started_at ?? null,
          lastRunFinishedAt: lastRun?.finished_at ?? null,
          lastUserMessage: lastUser ? { id: lastUser.id, createdAt: lastUser.created_at,
            text: reply?.unchanged || offset !== undefined ? '' : deliveryExcerpt(lastUser.content, '', 400, 2000) } : null,
          reply,
          pendingQuestions: pendingQuestionsFrom(sessionId),
        };
      };

      if (waitSeconds && isSessionWorkActive(sessionId)) {
        let closed = false;
        req.on('close', () => { closed = true; });
        const deadline = Date.now() + waitSeconds * 1000;
        while (!closed && Date.now() < deadline && isSessionWorkActive(sessionId) && !hasPendingQuestionsFrom(sessionId)) {
          await new Promise(resolve => setTimeout(resolve, 300));
        }
      }

      const result = snapshot();
      const reviewed = (caller.isAdmin || isAssistantChat(caller.sessionId)) && !result.running && !!result.lastRunStatus && !result.pendingQuestions.length;
      if (offset !== undefined && (!result.reply || result.reply.id !== replyId || offset > Number(result.reply.length)))
        return res.status(409).json({ error: '最新回复已变化或位置超出范围，请重新获取最新结果。' });
      if ((caller.isAdmin || isAssistantChat(caller.sessionId)) && !result.running && result.lastRunStatus === 'finished' &&
          result.reply?.afterLastUser && typeof result.reply.id === 'string' && !result.pendingQuestions.length) {
        collectedDelegation(sessionId, result.reply.id);
      }
      if (reviewed) noteCollected(sessionId, caller.sessionId);
      res.json(result);
    } catch (error) {
      console.error('[AssistantControl] 读取会话结果失败:', error);
      res.status(500).json({ error: '读取会话结果失败' });
    }
  });

  app.post(`${CLAB_CONTROL_BASE_PATH}/sessions`, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    if (!agentId || agentId.length > 100) {
      return res.status(400).json({ error: 'agentId 不能为空' });
    }
    if (body.title !== undefined && (typeof body.title !== 'string' || body.title.trim().length > 80)) {
      return res.status(400).json({ error: 'title 最多 80 个字符' });
    }
    if (body.message !== undefined && (typeof body.message !== 'string' || body.message.trim().length > 12000)) {
      return res.status(400).json({ error: 'message 最多 12000 个字符' });
    }
    if (body.cwd !== undefined && typeof body.cwd !== 'string') {
      return res.status(400).json({ error: 'cwd 必须是字符串' });
    }
    const callerId=callerOf(res).sessionId;
    if ((delegationDepth(callerId) ?? 0) >= MAX_DELEGATION_DEPTH) {
      return res.status(409).json({error:`助理往下最多派 ${MAX_DELEGATION_DEPTH} 层，当前会话已在第 ${MAX_DELEGATION_DEPTH} 层，未新建会话。请自己完成这项任务，或把需要分出去的部分汇报给上级。`});
    }
    const policy=assistantScope(callerId) ? currentPolicy() : undefined;
    const level=delegationMode(callerId);
    const ownerRun=runHub.activeRuns().find(run=>run.sessionId===callerId);
    const automatic=agentId==='auto' && policy?.auto;
    if (level) {
      if (automatic) {
        const route=await routeAssistant(String(body.message ?? body.title ?? ''),level,undefined,callerId);
        if (!route?.choice) return res.status(409).json({error:route?.denied ?? '没有符合条件的已授权成员，已停止自动分派。请汇报已有进展。'});
        agentId=route.choice.agent;
      }
      await refreshAllowance(agentId);
      const denied=permitMember(agentId,level,true);
      if (denied) return res.status(403).json({error:denied});
    }
    const agent = registry.hasAgent(agentId) ? registry.get(agentId) : undefined;
    if (!agent) return res.status(400).json({ error: `未知的 Agent：${agentId}` });
    if (!agent.capabilities.includes('chat')) {
      return res.status(400).json({ error: `该 Agent 不支持对话：${agentId}` });
    }

    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : AUTO_SESSION_TITLE;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
    if (cwd && validateDirectory(cwd) === 'not-found') {
      return res.status(400).json({ error: `工作目录不存在：${cwd}` });
    }

    const host = getAssistantControlHost();
    if (message && !host) {
      return res.status(503).json({ error: '宿主控制通道尚未就绪，请稍后再试' });
    }

    if (automatic && ownerRun) {
      const claim=runHub.claimAutoDispatch(ownerRun.runId,JSON.stringify([cwd,message || title]));
      if (claim==='finished') return res.status(409).json({error:'发起委派的回合已结束，已停止自动分派。'});
      if (claim==='duplicate') return res.status(409).json({error:'本轮已自动分派相同任务，请查看已有任务的结果。'});
    }

    try {
      const now = new Date().toISOString();
      const session = createSession({
        id: uuidv4(),
        title,
        model: resolveModelForAgent(agentId) ?? '',
        agent_id: agentId,
        sdk_session_id: null,
        kind: 'direct',
        agent_ids: null,
        orchestration: null,
        cwd: cwd || null,
        reasoning_effort: null,
        scenario_id: null,
        system_prompt: null,
        permission_mode: level ?? null,
        project_id: projectIdForCwd(cwd),
        created_at: now,
        updated_at: now,
        archived_at: null,
        sidebar_section: null,
        pinned: 0,
      });

      if (!setDelegationLink(session.id, callerId, ownerRun?.runId ?? null)) {
        deleteSession(session.id);
        return res.status(409).json({ error: '委派层级过深，无法继续分派' });
      }

      sessionChanges.record(session.id, 'Clab MCP', 'create');
      if (!message || !host) {
        return res.json({ session: sessionSummary(session), started: false, parentSessionId: callerOf(res).sessionId });
      }

      let accepted = false;
      let acceptError: string | undefined;
      let settle!: (value: boolean) => void;
      const settled = new Promise<boolean>(resolve => { settle = resolve; });
      const turn = deliverConversationTurn(host, session, message, {
        client: 'clab-mcp',
        onAccepted: () => {
          accepted = true;
          settle(true);
          if (isAssistantChat(callerId) && ownerRun) trackDelegation(session.id, callerId, ownerRun.runId);
        },
      }).then(outcome => {
        if (outcome.error) {
          if (!accepted) acceptError = outcome.error;
          console.warn(`[AssistantControl] 会话 ${session.id} 的后台回合未完成: ${outcome.error}`);
        }
        settle(accepted);
        return outcome;
      }).catch(error => {
        const text = error instanceof Error ? error.message : String(error);
        if (!accepted) acceptError = text;
        settle(accepted);
        console.warn(`[AssistantControl] 会话 ${session.id} 的后台回合启动失败: ${text}`);
        return { messageId: undefined, error: text };
      });
      void turn;

      let timer: ReturnType<typeof setTimeout> | undefined;
      const started = await Promise.race([
        settled,
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), 15_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      const error = acceptError ?? (started ? undefined : '等待后台回合启动确认超时，稍后可在会话列表查看');
      res.json({
        session: sessionSummary(session),
        started,
        parentSessionId: callerOf(res).sessionId,
        ...(error ? { error } : {}),
      });
    } catch (error) {
      console.error('[AssistantControl] 新建会话失败:', error);
      res.status(500).json({ error: '新建会话失败' });
    }
  });

  app.post(`${CLAB_CONTROL_BASE_PATH}/sessions/:id/messages`, async (req, res) => {
    const toSessionId = String(req.params.id ?? '').trim();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.message !== undefined && typeof body.message !== 'string') {
      return res.status(400).json({ error: 'message 必须是字符串' });
    }
    if (body.questionId !== undefined && typeof body.questionId !== 'string') {
      return res.status(400).json({ error: 'questionId 必须是字符串' });
    }
    if (body.forceTurn !== undefined && typeof body.forceTurn !== 'boolean') {
      return res.status(400).json({ error: 'forceTurn 必须是布尔值' });
    }
    if (body.notifyWhenIdle !== undefined && typeof body.notifyWhenIdle !== 'boolean') {
      return res.status(400).json({ error: 'notifyWhenIdle 必须是布尔值' });
    }
    const caller = callerOf(res);
    try {
      const result = await sendSessionMessage({
        client: 'clab-mcp',
        callerSessionId: caller.sessionId,
        isAdminCaller: caller.isAdmin,
        toSessionId,
        message: body.message as string | undefined,
        questionId: body.questionId as string | undefined,
        forceTurn: body.forceTurn as boolean | undefined,
        notifyWhenIdle: body.notifyWhenIdle as boolean | undefined,
      });
      res.json(result);
    } catch (error) {
      sendError(res, error, '发送会话消息失败');
    }
  });

  app.post(`${CLAB_CONTROL_BASE_PATH}/questions`, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.question !== 'string' || !body.question.trim()) {
      return res.status(400).json({ error: 'question 必须是非空字符串' });
    }
    let waitSeconds = 20;
    if (body.waitSeconds !== undefined) {
      if (typeof body.waitSeconds !== 'number' || !Number.isInteger(body.waitSeconds) || body.waitSeconds < 0 || body.waitSeconds > 20) {
        return res.status(400).json({ error: 'waitSeconds 必须是 0 到 20 的整数' });
      }
      waitSeconds = body.waitSeconds;
    }
    try {
      const result = await askCaller({
        fromSessionId: callerOf(res).sessionId,
        question: body.question,
        waitSeconds,
      });
      res.json(result);
    } catch (error) {
      sendError(res, error, '向调用方提问失败');
    }
  });
}
