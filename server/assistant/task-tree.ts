import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID, isAssistantTopic, ASSISTANT_TOPIC_PREFIX } from '../../shared/assistant-session.js';
import { isContinueRequest } from '../../shared/conversation-continue.js';
import { retryableTask, type AssistantTask, type AssistantTaskAction } from '../../shared/assistant-tasks.js';
import { loadHiddenAgentIds } from '../agents/hiddenAgents.js';
import { registry } from '../agents/registry.js';
import { listPendingPermissionMeta } from '../agents/permissionMeta.js';
import { getAssistantControlHost } from '../assistant-control.js';
import { deliverConversationTurn, postToTurnServer } from '../conversation-turn.js';
import { isForwardTargetBusy } from '../conversation-forward.js';
import { createAssistantTopic } from '../assistant-session.js';
import db, { getLatestSessionRun, getMessage, getSession, updateSession, withTransaction, sessionChanges } from '../db.js';
import { isProjectTaskSessionReserved } from '../project-task-runs.js';
import { isSessionWorkActive, runHub } from '../run-hub.js';
import { mayEnterScheduleSession } from '../schedule-receipts.js';
import { sessionMoving } from '../workspace-activity.js';
import { assistantCommunications, pendingQuestionsFrom, stopTaskMessages } from './messaging.js';
import { assistantTaskIds, childTasksOfRun, parentOf } from './session-links.js';
import { delegationMode, permitMember, refreshAllowance } from './routing.js';
import { changePersonal, personalSnapshot } from './personal.js';
import { changeLearning, learningSnapshot } from './learning.js';
import { changePlan, upcomingPlan } from './plans.js';
import { localManagement } from '../local-access.js';
import { registerAssistantDay } from './day.js';
import { registerAssistantRouting } from './routing.js';

const starting = new Set<string>();
const base = '/api/assistant/tasks';
const actions: AssistantTaskAction[] = ['pause', 'resume', 'stop', 'retry', 'reassign', 'supplement'];
const lastReply = db.prepare(`SELECT id, created_at, tokens, role,trim(content) <> '' AS hasText FROM messages
  WHERE session_id=? AND id NOT LIKE 'child-note-%' ORDER BY created_at DESC, rowid DESC LIMIT 1`);
const instructions = db.prepare(`SELECT id, substr(content, 1, 180) AS brief FROM messages
  WHERE session_id=? AND role='user' ORDER BY created_at DESC, rowid DESC`);
interface Entry { task: AssistantTask; runId?: string; messageId?: string }

function reserved(id: string) {
  return !mayEnterScheduleSession(id, undefined) || isProjectTaskSessionReserved(id)
    || isForwardTargetBusy(id) || sessionMoving(id);
}

export function stopChildTasks(parent: string, runId: string) {
  const ids = new Set(childTasksOfRun(parent, runId));
  if (assistantTaskIds().includes(parent)) stopTaskMessages(parent);
  const active = new Map(runHub.activeRuns().map(run => [run.sessionId, run.runId]));
  for (const id of ids) {
    if (reserved(id)) continue;
    const run = active.get(id);
    if (run ? runHub.stop(run) : !isSessionWorkActive(id)) {
      if (!run && getSession(id)?.paused_message_id) clearPaused(id);
      stopTaskMessages(id);
    }
  }
}

function clearPaused(id: string) {
  updateSession(id, { paused_message_id: null, paused_reply_id: null, paused_permission_mode: null, paused_guidance: null });
}

function options() {
  const hidden = new Set(loadHiddenAgentIds());
  return registry.list().filter(a => a.capabilities.includes('chat') && !hidden.has(a.id) &&
    ['ready', 'unknown', 'probe-timeout'].includes(a.status.availability))
    .map(({ id, name }) => ({ id, name }));
}

function tasks() {
  const visible = new Set<string>([ASSISTANT_SESSION_ID]);
  const running = new Map(runHub.activeRuns().map(run => [run.sessionId, run]));
  const approvals = new Map(listPendingPermissionMeta().map(item => [item.sessionId, item.requestId]));
  const out = new Map<string, Entry>();
  for (const id of assistantTaskIds()) {
    const parentId = parentOf(id);
    const session = getSession(id);
    if (parentId && isAssistantTopic(parentId) && !visible.has(parentId)) {
      const root = getSession(parentId);
      if (root && !root.archived_at) visible.add(parentId);
    }
    if (!parentId || !visible.has(parentId) || !session || session.archived_at || session.kind !== 'direct' || !session.agent_id) continue;
    visible.add(id);
    const live = running.get(id);
    const last = getLatestSessionRun(id);
    // 重试时应恢复真正的要求，不能把恢复暂停操作生成的「继续」作为任务本身。
    let input: { id: string; brief: string } | undefined;
    for (const item of instructions.iterate(id)) {
      const row = { id: String(item.id), brief: String(item.brief) };
      input ??= row;
      if (!isContinueRequest(row.brief)) { input = row; break; }
    }
    const tail = lastReply.get(id);
    const answered = tail?.role === 'assistant' && !!tail.hasText;
    const status: AssistantTask['status'] = live ? 'running'
      : starting.has(id) || isSessionWorkActive(id) ? 'starting'
      : session.paused_message_id ? 'paused'
      : !input ? 'idle'
      : !last || last.status === 'finished' && !answered ? 'unanswered'
      : last.status === 'running' ? 'interrupted' : last.status;
    const started = live?.startedAt ?? Date.parse(last?.started_at ?? '');
    const ended = live ? Date.now() : Date.parse(last?.finished_at ?? '');
    const messageId = session.paused_message_id || input?.id;
    const prompt = session.paused_message_id ? getMessage(session.paused_message_id)?.content.slice(0, 180) : input?.brief;
    const approvalId = live && approvals.get(id);
    const questionId = !approvalId && pendingQuestionsFrom(id)[0]?.questionId;
    const task: AssistantTask = {
      id, parentId, title: session.title, agentId: session.agent_id,
      agentName: registry.get(session.agent_id)?.name ?? session.agent_id,
      status, activity: live && runHub.activity(live.runId),
      waiting: approvalId ? 'approval' : questionId ? 'question' : undefined,
      waitingId: approvalId || questionId || undefined,
      elapsedMs: input && Number.isFinite(ended - started) ? Math.max(0, ended - started) : undefined,
      prompt,
      requestedAt: messageId ? getMessage(messageId)?.created_at : undefined,
      requestId: messageId,
      resultId: answered && !live ? String(tail.id) : undefined,
      resultAt: answered && !live ? String(tail.created_at) : undefined,
      tokens: answered && !live && typeof tail.tokens === 'number' ? tail.tokens : undefined,
      version: JSON.stringify([parentId, session.agent_id, live?.runId ?? last?.id, status, messageId, session.updated_at]),
    };
    out.set(id, { task, runId: live?.runId, messageId });
  }
  return out;
}

async function apply(entry: Entry, action: AssistantTaskAction, message: string, agentId: string) {
  const { task, runId, messageId } = entry;
  const id = task.id;
  let session = getSession(id)!;
  if (action === 'pause' || action === 'stop') {
    if (action === 'stop' && task.status === 'paused') {
      clearPaused(id);
    } else if (!runId || !runHub.stop(runId, action === 'pause')) {
      throw new Error('当前回合已结束或暂时无法暂停');
    }
    if (action === 'stop') stopTaskMessages(id);
    return;
  }
  const host = getAssistantControlHost();
  if (!host) throw new Error('服务尚未就绪');
  const post = async (path: string, body: unknown) => {
    const res = await postToTurnServer(host, '/api/sessions/' + encodeURIComponent(id) + path, body, AbortSignal.timeout(15000));
    const result = await res.json().catch(() => null) as { error?: string } | null;
    if (!res.ok) throw new Error(result?.error || '操作失败，请刷新后重试');
  };
  if (action === 'supplement' && runId) {
    await post('/followups', { action: 'add', id: randomUUID(), message });
    return;
  }
  if (runId || isSessionWorkActive(id)) throw new Error('请等当前执行结束后重试');
  const paused = session.paused_message_id;
  const input = messageId && getMessage(messageId);
  const text = action === 'supplement' ? message : paused ? '继续' : input && input.session_id === id && input.role === 'user' ? input.content : '';
  if (!text) throw new Error('原任务消息已删除');
  if (action === 'reassign') {
    await refreshAllowance(agentId);
    const mode=delegationMode(id);
    if (mode) {
      const reason=permitMember(agentId,mode,true);
      if (reason) throw new Error(reason);
    }
    await post('/handoff', { expectedAgentId: session.agent_id, targetAgentId: agentId });
    session = getSession(id)!;
    if (session.agent_id !== agentId) throw new Error('会话绑定已变更，请刷新后重试');
  }
  // 只等待真实 /api/chat 接收，后台流继续消费到结束。控制请求不持有也不传递提权选项。
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('等待启动确认超时，请先查看成员会话')), 15000);
      void deliverConversationTurn(host, session, text, {
        resume: action === 'retry' && !paused, resumePausedMessageId: paused || undefined,
        onAccepted: resolve,
      }).catch(reject);
    });
  } catch (error) {
    if (action === 'reassign') throw new Error('已改派，启动未确认。' + (error as Error).message);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function assistantTaskSnapshot(includeOptions = true) {
  const items = [...tasks().values()].map(row => row.task);
  return { tasks: items, agents: includeOptions && items.length ? options() : [] };
}

export function registerAssistantTaskRoutes(app: Express) {
  registerAssistantRouting(app);
  registerAssistantDay(app, () => assistantTaskSnapshot(false).tasks);
  const personal = '/api/assistant/personal';
  const learning = personal + '/learning';
  // Keep time-sensitive private topics out of model context and remote snapshots.
  const localView = (view = learningSnapshot()) => {
    if (!view.enabled || view.unavailable) return view;
    const plan = upcomingPlan();
    return plan ? { ...view, plan } : view;
  };
  app.get(learning, localManagement, (req, res) => {
    const view = localView();
    const offerId = view.plan?.id ?? view.offer?.id;
    res.set('Cache-Control', 'no-store').json(req.query.badge === '1'
      ? { available: !!offerId, offerId } : view);
  });
  app.post(learning, localManagement, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { action, id, preference, expectedLabel } = req.body ?? {};
      if (action === 'topicDraft') {
        const result = withTransaction(() => {
          const offer = learningSnapshot().offer;
          if (!offer || offer.id !== id) throw new Error('建议已变化，请重新查看。');
          const view = changeLearning('draft', id);
          const session = createAssistantTopic('');
          return { view, draft: offer.draft, sessionId: session.id };
        });
        sessionChanges.record(result.sessionId, undefined, 'create');
        res.json({ ...localView(result.view), topic: { id: result.sessionId, draft: result.draft } });
      } else if (typeof action === 'string' && action.startsWith('plan')) {
        const plan = changePlan(action, id);
        res.json({ ...localView(), prepare: action === 'planDraft' ? plan : undefined });
      } else res.json(localView(changeLearning(action, id, preference, expectedLabel)));
    }
    catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });
  app.get(personal, localManagement, (req, res) => {
    const controller = req.query.controller;
    if (controller && controller !== ASSISTANT_SESSION_ID && !isAssistantTopic(controller)) return res.sendStatus(400);
    const choices = req.query.choices === '1'
      ? db.prepare(`SELECT id AS value, title AS label, substr(updated_at,1,10) AS hint FROM sessions
          WHERE id<>? AND id NOT LIKE ? AND kind='direct' AND archived_at IS NULL ORDER BY updated_at DESC`).all(ASSISTANT_SESSION_ID, ASSISTANT_TOPIC_PREFIX + '%')
      : undefined;
    res.json({ ...personalSnapshot(Date.now(), typeof controller === 'string' && isAssistantTopic(controller) ? controller : undefined), choices });
  });
  app.post(personal, localManagement, (req, res) => {
    if (!req.body || typeof req.body.action !== 'string') return res.status(400).json({ error: '缺少跟进操作。' });
    const { controller } = req.body;
    if (controller && controller !== ASSISTANT_SESSION_ID && !isAssistantTopic(controller)) return res.sendStatus(400);
    try { res.json({ message: changePersonal(req.body, undefined, Date.now(), isAssistantTopic(controller) ? controller : undefined) }); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });
  app.get(base, (_req, res) => {
    const count = db.prepare('SELECT COUNT(*) AS n FROM assistant_followups WHERE finished IS NULL').get();
    const snapshot = assistantTaskSnapshot();
    const members = new Map(snapshot.tasks.map(task => [task.id, task.agentId]));
    members.set(ASSISTANT_SESSION_ID, 'clab-assistant');
    for (const { parentId } of snapshot.tasks) if (isAssistantTopic(parentId)) members.set(parentId, 'clab-assistant');
    res.set('Cache-Control', 'no-store').json({ ...snapshot, communications: assistantCommunications(members), personalCount: count?.n });
  });
  app.post(base, async (req, res) => {
    const { action, targets, agentId, message } = req.body ?? {};
    if (!actions.includes(action) || !Array.isArray(targets) || !targets.length ||
        (targets.length > 1 && !['pause', 'stop', 'resume'].includes(action)) ||
        (action === 'supplement' && (typeof message !== 'string' || !message.trim() || message.length > 12000))) {
      return res.status(400).json({ error: '任务操作参数无效' });
    }
    const current = tasks();
    const chosen = new Map<string, Entry>();
    for (const item of targets) {
      const entry = current.get(item?.id);
      if (!entry || chosen.has(item.id)) return res.status(403).json({ error: '仅可操作助理派发的任务' });
      const { task } = entry;
      if (task.version !== item.version || starting.has(task.id) || task.status === 'starting' || reserved(task.id) ||
          (action === 'retry' && !retryableTask(task)) || (action === 'resume' && task.status !== 'paused') ||
          (action === 'pause' && !entry.runId) || (action === 'stop' && !entry.runId && task.status !== 'paused') ||
          (action === 'reassign' && (!entry.messageId || !!entry.runId || task.agentId === agentId || !options().some(a => a.id === agentId)))) {
        return res.status(409).json({ error: '任务或执行成员已变更，请刷新后重试' });
      }
      chosen.set(task.id, entry);
    }
    // 在任务树明确停止分支时覆盖已暂停或重新接续过的下级。直接停止聊天
    // 回合则由 stopChildTasks 按 ownerRunId 缩小到该轮分派的任务。
    if (action === 'stop') {
      const branch = new Set(chosen.keys());
      for (const [id, entry] of current) {
        if (!branch.has(entry.task.parentId)) continue;
        branch.add(id);
        if (entry.task.status === 'starting' || starting.has(id) || reserved(id)) {
          return res.status(409).json({ error: '下级任务正在启动或被其他操作使用，请刷新后重试' });
        }
        if (entry.runId || entry.task.status === 'paused') chosen.set(id, entry);
      }
    }
    const errors: string[] = [];
    await Promise.all([...chosen].map(async ([id, entry]) => {
      starting.add(id);
      try { await apply(entry, action, action === 'supplement' ? message.trim() : '', agentId); }
      catch (error) { errors.push(entry.task.title + ' ' + (error as Error).message); }
      finally { starting.delete(id); }
    }));
    if (errors.length) return res.status(409).json({ error: errors.join('\n') });
    res.json({ accepted: chosen.size });
  });
}
