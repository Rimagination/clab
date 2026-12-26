import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Express, Response } from 'express';
import type { DispatchReceipt, DispatchTask, FleetApproval, FleetSnapshot, FleetTargets } from '../shared/fleet.js';
import { behaviorOfKind, type PermissionOption } from '../shared/permissions.js';
import db, { createSession, getRecentDirectories, listProjects, withTransaction } from './db.js';
import { registry } from './agents/registry.js';
import { loadHiddenAgentIds } from './agents/hiddenAgents.js';
import { listPendingPermissionMeta, takePendingPermissionMeta } from './agents/permissionMeta.js';
import { getAssistantControlHost } from './assistant-control.js';
import { deliverConversationTurn, postToTurnServer } from './conversation-turn.js';
import { listResearchAttention } from './research-queue.js';
import { projectIdForCwd } from './project-ownership.js';
import { validateDirectory } from './workspaceDir.js';
import { resolveModelForAgent } from './model-routing.js';
import { runHub } from './run-hub.js';
import { notices, outstandingApprovals } from './workbench.js';
import type { FleetTransport } from './fleet-transport.js';
import { dispatchPeer, registerFleetQueue, queuedTargetBusy } from './fleet-queue.js';
import { dismissOperation, recordOperation, registerOperationRecovery } from './fleet-recovery.js';
import type { OperationStatus } from '../shared/fleet-recovery.js';

function targets(): FleetTargets {
  const hidden = new Set(loadHiddenAgentIds());
  const agents = registry.list().filter(agent => agent.capabilities.includes('chat') &&
    !hidden.has(agent.id) && agent.status.availability === 'ready').map(({ id, name }) => ({ id, name }));
  const directories = [...new Set([...getRecentDirectories(), ...listProjects().map(p => p.path)])];
  return { agents, directories, dispatchPeer };
}

const once: PermissionOption[] = [
  { id: 'reject_once', kind: 'reject_once', label: '拒绝' },
  { id: 'allow_once', kind: 'allow_once', label: '允许' },
];

function approvals(): FleetApproval[] {
  const pending = new Map(listPendingPermissionMeta().map(meta => [meta.requestId, meta]));
  return outstandingApprovals().flatMap(event => {
    const meta = pending.get(event.requestId);
    if (!meta || meta.toolName !== event.toolName) return [];
    const options = meta.options?.length ? meta.options : event.options?.length ? event.options : once;
    return [{ ...event, toolUseId: event.toolUseId ?? '', expiresAt: meta.expiresAt,
      options: options.filter(o => o.kind === 'allow_once' || o.kind === 'reject_once') }];
  });
}

// Never include SDK identifiers, prompts, message bodies, credentials or downstream hosts.
function snapshot(): FleetSnapshot {
  const running = new Set(runHub.activeRuns().map(run => run.sessionId));
  const rows = db.prepare(`SELECT id,title,cwd,agent_id,agent_ids,updated_at,archived_at FROM sessions
    ORDER BY updated_at DESC`).all() as unknown as Array<{
      id: string; title: string; cwd: string | null; agent_id: string | null; agent_ids: string | null;
      updated_at: string; archived_at: string | null;
    }>;
  const decisions = listResearchAttention().filter(item => !item.decision.answer).map(({ sessionId, sessionTitle, decision }) => ({
    sessionId, title: sessionTitle, id: decision.id, kind: 'decision' as const, options: decision.options,
    detail: [decision.question, decision.reason].filter(Boolean).join('\n'), at: decision.requestedAt,
  }));
  return { ...targets(), notices: [...decisions, ...notices()], approvals: approvals(), sessions: rows.map(row => ({
    id: row.id, title: row.title, cwd: row.cwd, updated: row.updated_at, archived: !!row.archived_at,
    agents: row.agent_id ? [row.agent_id] : JSON.parse(row.agent_ids || '[]'), running: running.has(row.id),
  })) };
}

async function answerDecision(body: Record<string, unknown>, res: Response) {
  const host = getAssistantControlHost();
  const item = listResearchAttention().find(row => !row.decision.answer &&
    row.sessionId === body.sessionId && row.decision.id === body.id);
  if (!host || !item || ![item.sessionId, item.chapterId || item.taskId, item.decision.id].every(id => /^[\w:-]+$/.test(id))) {
    return res.status(409).json({ error: '此问题已变更或已处理。' });
  }
  const target = item.chapterId ? '/book/' + item.chapterId : '/task/' + item.taskId;
  const route = item.source === 'assistant' ? '/api/assistant/attention/' + item.decision.id + '/answer'
    : '/api/research/' + item.sessionId + target + '/decision/' + item.decision.id;
  const reply = await postToTurnServer(host, route, { text: body.text }, AbortSignal.timeout(12_000));
  if (!reply.ok) return res.status(reply.status).json(await reply.json().catch(() => ({})));
  await reply.body?.cancel();
  res.json({ success: true });
}

function approve(body: Record<string, unknown>, res: Response) {
  const current = approvals().find(item => item.requestId === body.requestId && item.sessionId === body.sessionId &&
    item.timestamp === body.timestamp);
  const option = current?.options.find(o => o.id === body.optionId && o.kind === body.kind);
  if (!current || !option || body.persistAgent) return res.status(409).json({ error: '审批已变更或不支持此选项。' });
  const hit = registry.resolvePermissionAnywhere(current.requestId, {
    behavior: behaviorOfKind(option.kind), optionId: option.id,
  });
  if (!hit) return res.status(409).json({ error: '审批已处理或已过期。' });
  takePendingPermissionMeta(current.requestId);
  res.json({ success: true });
}

const starting = new Set<string>();
const taskDigest = ({ agentId, cwd, message }: DispatchTask) =>
  createHash('sha256').update(JSON.stringify([agentId, cwd, message])).digest('hex');

function dispatchStatus(id: string): OperationStatus {
  const row = db.prepare('SELECT d.sessionId,d.started,k.messageId FROM fleet_dispatch_keys k ' +
    'LEFT JOIN fleet_dispatches d ON k.id=d.id WHERE k.id=?').get(id);
  if (!row) return { state: 'missing' };
  if (!row.sessionId) return { state: 'deleted' };
  const sessionId = String(row.sessionId);
  if (row.started) return { state: 'complete', sessionId };
  if (starting.has(id)) return { state: 'pending', sessionId };
  const queued = db.prepare("SELECT 1 FROM chat_followups WHERE id=? AND session_id=? AND state<>'sent'").get(row.messageId, sessionId);
  if (queued) return { state: 'paused', sessionId };
  const sent = db.prepare('SELECT 1 FROM messages WHERE id=? AND session_id=?').get(row.messageId, sessionId);
  return { state: sent && db.prepare('SELECT 1 FROM runs WHERE session_id=?').get(sessionId) ? 'complete' : 'interrupted', sessionId };
}

// No recovery path starts a turn. If /api/chat already saved the client message,
// never enqueue it again. Otherwise expose it in the existing paused queue, where
// the user can review, edit, resume or discard it on the destination.
function finishDispatch(id: string, accepted: boolean, reason?: string) {
  return withTransaction(() => {
    const row = db.prepare('SELECT d.sessionId,k.messageId,p.message FROM fleet_dispatches d ' +
      'JOIN fleet_dispatch_keys k ON d.id=k.id JOIN fleet_dispatch_payloads p ON p.id=d.id WHERE d.id=?').get(id);
    if (!row) return;
    const saved = db.prepare('SELECT 1 FROM messages WHERE id=? AND session_id=?').get(row.messageId, row.sessionId);
    const started = accepted || !!(saved && db.prepare('SELECT 1 FROM runs WHERE session_id=?').get(row.sessionId));
    if (!started && !saved) {
      db.prepare("INSERT INTO chat_followups(id,session_id,message,scope,state) VALUES(?,?,?,'','restart')")
        .run(row.messageId, row.sessionId, row.message);
    }
    const error = started ? null : saved ? '任务消息已保存，启动状态不明，请检查会话。'
      : '任务未启动，已放入目标会话的待发送队列，请核对后继续。' + (reason ?? '');
    db.prepare('UPDATE fleet_dispatches SET started=?,error=? WHERE id=?').run(+started, error, id);
    db.prepare('DELETE FROM fleet_dispatch_payloads WHERE id=?').run(id);
    return { sessionId: String(row.sessionId), started, error: error ?? undefined };
  });
}

function initializeDispatches() {
  db.exec("CREATE TABLE IF NOT EXISTS fleet_dispatch_keys (id TEXT PRIMARY KEY,messageId TEXT NOT NULL);" +
    "INSERT OR IGNORE INTO fleet_dispatch_keys SELECT id,'' FROM fleet_dispatches;" +
    'CREATE TABLE IF NOT EXISTS fleet_dispatch_payloads (' +
    'id TEXT PRIMARY KEY REFERENCES fleet_dispatches(id) ON DELETE CASCADE,message TEXT NOT NULL)');
  for (const { id } of db.prepare('SELECT id FROM fleet_dispatch_payloads').all()) {
    if (!starting.has(String(id))) finishDispatch(String(id), false);
  }
}

// Session, immutable idempotency key and temporary payload commit together.
async function dispatch(task: DispatchTask, res: Response) {
  const { id, agentId, cwd, message } = task;
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof agentId !== 'string' ||
      typeof cwd !== 'string' || cwd.length > 4096 || typeof message !== 'string' ||
      !message.trim() || message.length > 16000) return res.status(400).json({ error: '请检查派发内容。' });
  const digest = taskDigest(task);
  const expected = (task as DispatchTask & { expectedPeer?: string }).expectedPeer;
  if (expected !== undefined && expected !== dispatchPeer) return res.status(409).json({ error: '目标工作区已变化。' });
  const previous = db.prepare('SELECT * FROM fleet_dispatches WHERE id = ?').get(id) as
    (DispatchReceipt & { digest: string }) | undefined;
  if (previous) {
    if (previous.digest !== digest) return res.status(409).json({ error: '此派发编号已使用。' });
    const status = dispatchStatus(id);
    return res.json({ sessionId: previous.sessionId, started: status.state === 'complete',
      error: status.state === 'complete' ? undefined : previous.error || undefined });
  }
  if (db.prepare('SELECT 1 FROM fleet_dispatch_keys WHERE id=?').get(id)) {
    return res.status(409).json({ error: '派发会话已删除，无法重复执行此请求。' });
  }
  if (expected && queuedTargetBusy()) return res.status(409).json({ error: '工作区繁忙，请稍后再试。' });
  const host = getAssistantControlHost();
  if (!host || !targets().agents.some(a => a.id === agentId)) {
    return res.status(409).json({ error: '这台机器上的 Agent 尚未就绪。' });
  }
  if (!path.isAbsolute(cwd) || validateDirectory(cwd) !== 'ok') {
    return res.status(400).json({ error: '请填写执行机器上已有目录的绝对路径。' });
  }
  const sessionId = randomUUID();
  const clientMessageId = randomUUID();
  const now = new Date().toISOString();
  const session = withTransaction(() => {
    const result = createSession({
      id: sessionId, title: message.trim().replace(/\s+/g, ' ').slice(0, 66),
      model: resolveModelForAgent(agentId) ?? '', agent_id: agentId, sdk_session_id: null,
      kind: 'direct', agent_ids: null, orchestration: null, reasoning_effort: null, scenario_id: null,
      permission_mode: 'default', system_prompt: null, cwd, project_id: projectIdForCwd(cwd),
      created_at: now, updated_at: now,
    });
    db.prepare('INSERT INTO fleet_dispatches(id,digest,sessionId) VALUES(?,?,?)').run(id, digest, sessionId);
    db.prepare('INSERT INTO fleet_dispatch_keys VALUES(?,?)').run(id, clientMessageId);
    db.prepare('INSERT INTO fleet_dispatch_payloads VALUES(?,?)').run(id, message);
    return result;
  });
  let settle!: (value: DispatchReceipt) => void;
  const ready = new Promise<DispatchReceipt>(resolve => { settle = resolve; });
  starting.add(id);
  const update = (started: boolean, error?: string) => {
    if (!starting.delete(id)) return;
    try {
      settle(finishDispatch(id, started, error) ?? { sessionId, started: false, error: '目标会话已删除。' });
    } catch {
      settle({ sessionId, started: false, error: '无法保存启动回执，请先查看目标会话。' });
    }
  };
  void deliverConversationTurn(host, session, message, { clientMessageId, onAccepted: () => update(true) })
    .catch(error => update(false, (error as Error).message));
  const timer = setTimeout(() => settle({ sessionId, started: false }), 16_000);
  try { res.json(await ready); }
  finally { clearTimeout(timer); }
}

export function registerFleetRoutes(app: Express, fleet: FleetTransport) {
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_dispatches (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, sessionId TEXT UNIQUE NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    started INTEGER NOT NULL DEFAULT 0, error TEXT)`);
  const base = '/api/fleet';
  initializeDispatches();
  registerOperationRecovery(app, 'dispatch', fleet, dispatchStatus);
  app.use(base, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const queue = registerFleetQueue(app, fleet, dispatchStatus, taskDigest);
  app.get(base + '/targets', (_req, res) => res.json(targets()));
  app.get(base + '/hosts', (_req, res) => res.json({ hosts: fleet.hosts() }));
  // Peer endpoints always act on this host, even when it has SSH connections of its own.
  app.get(base + '/peer/snapshot', (_req, res) => res.json(snapshot()));
  app.post(base + '/peer/approve', (req, res) => approve(req.body ?? {}, res));
  app.post(base + '/peer/decision', (req, res, next) => { void answerDecision(req.body ?? {}, res).catch(next); });
  app.post(base + '/peer/dispatch', (req, res, next) => { void dispatch(req.body ?? {}, res).catch(next); });

  const relay = async (res: Response, id: string, route: string, body?: unknown) => {
    try {
      const response = await fleet.request(id, route, body);
      if (response.status === 404) return res.status(409).json({ error: route.endsWith('/snapshot')
        ? '远端工作区版本较旧。请等任务结束后重启远端 Clab 工作区服务，再重新连接。'
        : '操作不可用，请检查主机版本和任务状态。' });
      const data = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) return res.status(response.status).json({ error: typeof data?.error === 'string' ? data.error : '操作失败，请刷新后再试。' });
      if (route.startsWith('/api/workbench/')) return res.json({ success: true });
      if (!data || (route.endsWith('/snapshot') && !validSnapshot(data))) throw new Error();
      if (route.endsWith('/snapshot')) queue.observe(id, data.dispatchPeer);
      if (route.endsWith('/dispatch') && (typeof data.sessionId !== 'string' || !/^[a-f0-9-]{36}$/.test(data.sessionId) ||
          typeof data.started !== 'boolean' || (data.error !== undefined && typeof data.error !== 'string'))) throw new Error();
      res.json(data);
    } catch { res.status(502).json({ error: '未收到工作区确认，请检查连接和任务状态。' }); }
  };
  // The controller records consent before the first network write. Checking an
  // uncertain response always uses the read-only route, never another dispatch.
  app.post(base + '/dispatch', (req, res, next) => {
    const { hostId, id, cwd, agentId, message } = req.body ?? {};
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof hostId !== 'string'
      || (hostId !== 'local' && !fleet.hosts().some(h => h.id === hostId))) {
      return res.status(409).json({ error: '请重新连接目标工作区。' });
    }
    const task: DispatchTask = { id, cwd, agentId, message };
    if (queue.conflicts(hostId, task)) return res.status(409).json({ error: '此任务已在派发队列中，请核对状态。' });
    try { recordOperation('dispatch', id, hostId, id, taskDigest(task)); }
    catch (error) { return res.status(409).json({ error: (error as Error).message }); }
    res.once('finish', () => {
      if ([400, 409].includes(res.statusCode)) {
        try { dismissOperation('dispatch', id); }
        catch { /* Keep an unresolved receipt if the journal is unavailable. */ }
      }
    });
    if (hostId === 'local') void dispatch(task, res).catch(next);
    else void relay(res, hostId, base + '/peer/dispatch', task);
  });
  app.get(base + '/hosts/:id', (req, res) => relay(res, req.params.id, base + '/peer/snapshot'));
  app.post(base + '/hosts/:id/:action', (req, res) => {
    const { id, action } = req.params;
    const body = req.body ?? {};
    if (action === 'dispatch' && queue.conflicts(id, body)) {
      return res.status(409).json({ error: '请在派发队列中管理此任务。' });
    }
    if (['dispatch', 'approve', 'decision'].includes(action)) return relay(res, id, base + '/peer/' + action, body);
    if ((action === 'questions' || action === 'review') && typeof body.id === 'string' && /^[\w:-][\w.:-]{0,159}$/.test(body.id)) {
      return relay(res, id, '/api/workbench/' + action + '/' + body.id, { sessionId: body.sessionId, text: body.text });
    }
    res.sendStatus(404);
  });
  return queue;
}

// Reject an incompatible host in isolation, before its records reach React.
function validSnapshot(data: Record<string, unknown>) {
  const { sessions, agents, directories, approvals, notices } = data;
  const text = (value: unknown) => typeof value === 'string';
  return Array.isArray(sessions) && sessions.every(s => text(s.id) && text(s.title) && (s.cwd === null || text(s.cwd)) &&
    text(s.updated) && typeof s.archived === 'boolean' && typeof s.running === 'boolean' && Array.isArray(s.agents) && s.agents.every(text)) &&
    Array.isArray(agents) && agents.every(a => text(a.id) && text(a.name)) &&
    Array.isArray(directories) && directories.every(text) &&
    Array.isArray(approvals) && approvals.every(a => text(a.sessionId) && text(a.requestId) && text(a.toolName) &&
      Number.isFinite(a.timestamp) && (a.rule == null || text(a.rule)) && a.input && typeof a.input === 'object' && Array.isArray(a.options) &&
      a.options.every((o: PermissionOption) => text(o.id) && text(o.label) && ['allow_once', 'reject_once'].includes(o.kind))) &&
    Array.isArray(notices) && notices.every(n => text(n.id) && text(n.sessionId) && text(n.title) &&
      (n.detail == null || text(n.detail)) && (n.at == null || text(n.at)) && (['question', 'queue', 'failed', 'interrupted'].includes(n.kind) ||
        (n.kind === 'decision' && Array.isArray(n.options) && n.options.every(text))));
}

