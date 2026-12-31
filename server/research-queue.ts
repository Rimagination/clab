import { randomBytes, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import type { Express } from 'express';
import { bookAttention } from './research-book.js';
import { listAssistantAttention } from './assistant-attention.js';
import { AssignmentConflict, assignmentProposal, assignmentState, decideAssignmentProposal, handleAssignmentMessage, removeAssignment, takeResearchAssignments } from './group-assignments.js';
import { applyActiveBookAssignment } from './research-book.js';
import { activeBlueprint } from './team-blueprints.js';
import { registry } from './agents/registry.js';
import { researchReviewConflict, researchRoleIssue, researchTeamSnapshot } from './research-blueprint.js';
import { getResearchTeamProfile } from './research-team.js';
import { RESEARCH_ROLES } from '../shared/research-team.js';
import db, { getSession } from './db.js';
import { CLAB_TOKEN_HEADER } from '../shared/harness-protocol.js';
import { isResearchGreeting, pendingResearchDecision, type ResearchAttentionItem, type ResearchDecision, type ResearchFollowUpMode,
  type ResearchProgress, type ResearchQueueState, type ResearchTask } from '../shared/research-queue.js';
import { researchRegister, researchSourceUrl } from './research-evidence.js';
import { researchDelivery } from './research-delivery.js';
import { experimentBlob } from './research-experiment.js';
import { dataDirPath } from './paths.js';

export const researchExperimentStore = join(dataDirPath, 'research-experiments');

import { selectedKnowledgeRefs } from './knowledge/picks.js';
import type { KbCitationRef } from '../shared/blocks.js';
const workerKey = randomBytes(32).toString('hex');
const workerHeader = 'x-clab-research-worker';
const active = new Map<string, { taskId: string; prompt: string; abort: () => void; steering: boolean; finished: Promise<void>; finish: () => void;
  progress: ResearchProgress; canAssign: (agent: string) => boolean }>();
const draining = new Set<string>();
const revisions = new Map<string, string>();
let loopback: { port: number; token?: string } | undefined;

db.exec(`
  CREATE TABLE IF NOT EXISTS research_queue (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    mode TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE INDEX IF NOT EXISTS research_queue_session ON research_queue(session_id);
  CREATE TABLE IF NOT EXISTS research_queue_knowledge (
    item_id TEXT PRIMARY KEY REFERENCES research_queue(id) ON DELETE CASCADE, citations TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS research_steer_assignments (
    item_id TEXT PRIMARY KEY REFERENCES research_queue(id) ON DELETE CASCADE,
    snapshot TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS research_queue_pause (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS research_tasks (
    id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    goal TEXT NOT NULL,
    status TEXT NOT NULL,
    progress TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS research_tasks_session ON research_tasks(session_id);
  CREATE INDEX IF NOT EXISTS research_tasks_with_decisions ON research_tasks(session_id)
    WHERE json_type(progress, '$.decisions') = 'array';
  CREATE TABLE IF NOT EXISTS research_delegation (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE
  );
`);

interface Item {
  id: string;
  text: string;
  mode: ResearchFollowUpMode;
  prompt: string;
  status: ResearchQueueState['items'][number]['status'];
}

function pause(id: string) {
  db.prepare('INSERT OR IGNORE INTO research_queue_pause(session_id) SELECT id FROM sessions WHERE id = ?').run(id);
}

function paused(id: string) {
  return !!db.prepare('SELECT 1 FROM research_queue_pause WHERE session_id = ?').get(id);
}

function itemsFor(id: string): Item[] {
  return db.prepare(`SELECT q.id, q.text, q.mode, q.prompt, q.status FROM research_queue q
    LEFT JOIN research_tasks t ON t.id = q.id AND t.session_id = q.session_id WHERE q.session_id = ?
    ORDER BY CASE q.status WHEN 'running' THEN 0 WHEN 'interrupted' THEN 1 ELSE 2 END,
    CASE WHEN q.mode = 'steer' THEN 0 WHEN t.id IS NOT NULL THEN 1 ELSE 2 END, q.rowid`).all(id) as unknown as Item[];
}

function currentRecord(id: string) {
  const rows = db.prepare(`SELECT id, goal, status, progress FROM research_tasks
    WHERE session_id = ? ORDER BY rowid DESC`).iterate(id) as unknown as
    Iterable<{ id: string; goal: string; status: ResearchTask['status']; progress: string }>;
  for (const { progress, ...task } of rows) {
    if (isResearchGreeting(task.goal)) continue;
    return { ...task, progress: JSON.parse(progress) as ResearchProgress };
  }
  return null;
}

// Only offer the prior study if the original question still belongs to the
// visible history preceding this user turn. Never follow an ID from a model.
export function previousResearch(sessionId: string, progress: ResearchProgress, visible: Set<string>) {
  const id = progress.previousTaskId;
  if (!id || !visible.has(id) || progress.blueprint || (progress.lanes.length && progress.reusedFrom !== id)) return;
  const row = db.prepare('SELECT goal, progress FROM research_tasks WHERE session_id=? AND id=?').get(sessionId, id);
  if (!row) return;
  const saved = JSON.parse(String(row.progress)) as ResearchProgress;
  if (!saved.lanes.length || saved.experimentRequest || saved.evidenceRefresh) return;
  return { id, goal: String(row.goal), progress: saved };
}

function currentTask(id: string): ResearchTask | null {
  const record = currentRecord(id);
  if (!record) return null;
  const { progress, ...task } = record;
  const { blueprint: _blueprint, decisions: _decisions, reportDraft, sourceRevisions, evidenceRefresh, experiment, experimentRequest, experimentReportPending, ...published } = progress;
  const decision = pendingResearchDecision(progress);
  const register = researchRegister(progress.lanes, sourceRevisions);
  return { ...published, ...task, decision, reportIssue: reportDraft?.issue, delivery: researchDelivery(progress, task.status),
    canRefreshEvidence: !decision && !experimentRequest && !experimentReportPending && reportDraft?.accepted === true && !!progress.reportMessageId && reportDraft.through === progress.lanes.length,
    canRunExperiment: !decision && !!getSession(id)?.cwd && !experimentRequest && !evidenceRefresh && !experimentReportPending && (!reportDraft || reportDraft.accepted === true),
    experimentPending: experimentRequest && {
      reviewing: !!experimentRequest.reviewing,
      total: experimentRequest.checkpoint?.total ?? 0,
      saved: experimentRequest.checkpoint?.steps.length ?? 0,
      currentStep: experimentRequest.checkpoint?.currentStep,
    },
    experiment: experiment && { ...experiment, steps: experiment.steps.map(step => ({ ...step,
      outputs: step.outputs.map(({ excerpt: _excerpt, ...output }) => output),
    })) },
    sources: register.sources.map(({ id, title, url, locator }) => ({ id, title, url, locator, version: register.versions[id] })),
  };
}

function state(id: string): ResearchQueueState {
  return {
    profileModels: getResearchTeamProfile(id)?.models,
    delegated: isResearchDelegated(id),
    active: active.has(id) || draining.has(id),
    steering: active.get(id)?.steering ?? false,
    paused: paused(id),
    revision: revisions.get(id) ?? null,
    proposal: assignmentProposal(id),
    task: currentTask(id),
    items: itemsFor(id).map(({ id, text, mode, status }) => ({ id, text, mode, status })),
  };
}

export { state as researchQueueState };

export function activeResearchSessionIds(): string[] {
  return [...new Set([...active.keys(), ...draining])];
}

export function isResearchDelegated(id: string) {
  return !!db.prepare('SELECT 1 FROM research_delegation WHERE session_id = ?').get(id);
}

export function researchWaitingForDecision(id: string) {
  return !!pendingResearchDecision(currentRecord(id)?.progress);
}

export function startResearchQueue(port: number, token?: string): void {
  // Resume unpaused experiments after host exit and keep manual pauses and pending steering decisions.
  const resuming = db.prepare(`SELECT q.id, q.session_id FROM research_queue q
    JOIN research_tasks t ON t.id = q.id AND t.session_id = q.session_id
    JOIN sessions s ON s.id = q.session_id AND s.kind = 'group' AND s.orchestration = 'research'
    WHERE q.status IN ('running', 'pending') AND json_type(t.progress, '$.experimentRequest') = 'object'
    AND json_extract(t.progress, '$.experimentIssue') IS NULL
    AND NOT EXISTS (SELECT 1 FROM research_queue_pause p WHERE p.session_id = q.session_id)
    AND NOT EXISTS (SELECT 1 FROM research_queue steer WHERE steer.session_id = q.session_id AND steer.mode = 'steer')`)
    .all() as unknown as { id: string; session_id: string }[];
  db.exec('BEGIN');
  try {
    db.exec(`
      INSERT OR IGNORE INTO research_queue_pause SELECT DISTINCT session_id FROM research_queue;
      UPDATE research_queue SET status = 'interrupted' WHERE status = 'running';
      UPDATE research_tasks SET status = 'interrupted' WHERE status = 'running';
    `);
    for (const { id, session_id } of resuming) {
      db.prepare("UPDATE research_queue SET status = 'pending' WHERE id = ?").run(id);
      db.prepare('DELETE FROM research_queue_pause WHERE session_id = ?').run(session_id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  loopback = { port, token };
  for (const { session_id } of resuming) kick(session_id);
}

export function stopResearchQueue(): Promise<void[]> {
  loopback = undefined;
  const runs = [...active.values()];
  for (const run of runs) run.abort();
  return Promise.all(runs.map(run => run.finished));
}

export function researchWorkerPrompt(id: string, key: string | undefined, itemId: string | undefined) {
  if (!loopback || key !== workerKey || !itemId || paused(id)) return undefined;
  const item = itemsFor(id).find(item => item.id === itemId && item.status === 'running');
  if (!item) return;
  const saved = db.prepare('SELECT citations FROM research_queue_knowledge WHERE item_id=?').get(itemId);
  return { ...item, pickedRefs: saved ? JSON.parse(String(saved.citations)) as KbCitationRef[] : undefined };
}

export function researchQueueReserved(id: string) {
  return draining.has(id);
}

export function beginResearch(id: string, taskId: string, prompt: string, abort: () => void,
  team: ResearchProgress['teamProfile'], canAssign: (agent: string) => boolean): ResearchProgress {
  let progress: ResearchProgress;
  db.exec('SAVEPOINT begin_research');
  try {
    const existing = db.prepare('SELECT progress FROM research_tasks WHERE session_id=? AND id=?').get(id, taskId) as {progress:string} | undefined;
    if (existing) {
      progress = JSON.parse(existing.progress);
      // Older tasks only stored the A/B profile. Resume its assignments without consuming a new instruction.
      progress.assignments ??= { ...progress.teamProfile?.roles };
    } else {
      const steering = db.prepare('SELECT snapshot FROM research_steer_assignments WHERE item_id=?').get(taskId) as {snapshot:string} | undefined;
      const snapshot = steering ? JSON.parse(steering.snapshot)
        : researchTeamSnapshot(team, takeResearchAssignments(id), activeBlueprint(id));
      const previousTaskId = currentRecord(id)?.id;
      progress = { plan: [], lanes: [], ...snapshot, previousTaskId };
    }
    db.prepare(`INSERT INTO research_tasks(id, session_id, goal, status, progress)
      VALUES (?, ?, ?, 'running', ?) ON CONFLICT(id) DO UPDATE SET status='running', progress=excluded.progress`)
      .run(taskId, id, prompt, JSON.stringify(progress));
    db.exec('RELEASE begin_research');
  } catch (error) {
    db.exec('ROLLBACK TO begin_research; RELEASE begin_research');
    throw error;
  }
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  active.set(id, { taskId, prompt, abort, steering: false, finished, finish, progress, canAssign });
  return progress;
}

export function submitAssignmentChat(session: NonNullable<ReturnType<typeof getSession>>, text: string) {
  const run = active.get(session.id);
  let applied: Record<string, string> | undefined;
  const reply = handleAssignmentMessage(session, text, run && (owners => {
    if (run.steering) return '正在切换研究方向，请在切换完成后再发本次分工。';
    const missing = Object.values(owners).find(agent => !run.canAssign(agent));
    if (missing) return missing + ' 当前无法参与本轮研究，请检查成员状态和群聊权限。本次分工未变更。';
    const assignments = { ...run.progress.assignments, ...owners };
    const template = run.progress.blueprint;
    if (template) {
      for (const { id } of RESEARCH_ROLES) {
        if (!owners[id]) continue;
        const issue = researchRoleIssue(template, id, registry.get(owners[id])?.capabilities ?? []);
        if (issue) return issue + '本次分工未变更。';
      }
      if (researchReviewConflict(template, assignments)) return '本模板要求独立复核。取证和撰写成员不能兼任复核，本次分工未变更。';
    }
    const updated = db.prepare("UPDATE research_tasks SET progress=? WHERE session_id=? AND id=? AND status='running'")
      .run(JSON.stringify({ ...run.progress, assignments }), session.id, run.taskId);
    if (!updated.changes) return '当前任务已经收尾，请为下一项任务重新发送分工。';
    applied = owners;
    return undefined;
  }), owners => applyActiveBookAssignment(session, owners));
  if (applied && run) Object.assign(run.progress.assignments!, applied);
  if (reply) revisions.set(session.id, randomUUID());
  return reply;
}

export function saveResearchProgress(id: string, taskId: string, progress: ResearchProgress, outcome?: 'partial' | 'complete'): void {
  if (active.get(id)?.taskId !== taskId) return;
  db.prepare("UPDATE research_tasks SET progress = ?, status = ? WHERE id = ? AND session_id = ? AND status = 'running'")
    .run(JSON.stringify(progress), outcome ?? 'running', taskId, id);
}

export function finishResearch(id: string, completed: boolean, deliver?: (text: string) => void, stopReason?: string): boolean {
  const run = active.get(id);
  if (!run) return false;
  db.prepare("UPDATE research_tasks SET status = ? WHERE id = ? AND session_id = ? AND status = 'running'")
    .run(completed ? 'partial' : 'interrupted', run.taskId, id);
  active.delete(id);
  run.finish();
  revisions.set(id, randomUUID());
  if (!completed && !run.steering && loopback) pause(id);
  kick(id);
  if (deliver && !run.steering) {
    const record = currentRecord(id);
    if (record?.id === run.taskId) {
      const text = researchDelivery(record.progress, record.status, stopReason);
      if (text) deliver(text);
    }
  }
  return run.steering;
}

function kick(id: string) {
  queueMicrotask(() => void drain(id).catch(error => {
    pause(id);
    console.error('[Research Queue]', (error as Error).message);
  }));
}

export function resumeArchivedResearch(id: string) {
  kick(id);
}

async function drain(id: string) {
  if (!loopback || active.has(id) || draining.has(id) || paused(id)) return;
  const session = getSession(id);
  if (session?.kind !== 'group' || session.orchestration !== 'research' || session.archived_at) return;
  const item = itemsFor(id).find(row => row.status === 'pending');
  if (!item || researchWaitingForDecision(id)) return;

  draining.add(id);
  db.prepare("UPDATE research_queue SET status = 'running' WHERE id = ?").run(item.id);
  let retryDelay = 0;
  try {
    const response = await fetch(`http://127.0.0.1:${loopback.port}/api/group-chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [workerHeader]: workerKey,
        'x-clab-research-item': item.id,
        ...(loopback.token ? { [CLAB_TOKEN_HEADER]: loopback.token } : {}),
      },
      body: JSON.stringify({
        sessionId: id, message: item.text, agentIds: JSON.parse(session.agent_ids ?? '[]'),
        orchestration: 'research', cwd: session.cwd, reasoningEffort: session.reasoning_effort,
        scenarioId: session.scenario_id,
      }),
      signal: AbortSignal.timeout(60 * 60_000),
    });
    if (response.status === 409) {
      await response.body?.cancel();
      db.prepare("UPDATE research_queue SET status = 'pending' WHERE id = ?").run(item.id);
      retryDelay = 250;
      return;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Research 返回 HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let remainder = '';
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const lines = (remainder + decoder.decode(value, { stream: true })).split('\n');
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const frame = JSON.parse(line.slice(6));
          if (frame.type === 'done') finished = frame.researchCompleted || frame.researchSuperseded;
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (!finished) throw new Error('研究任务中断');
    db.prepare('DELETE FROM research_queue WHERE id = ?').run(item.id);
  } catch (error) {
    // Host shutdown leaves the queue record recoverable by startResearchQueue.
    if (!loopback) return;
    db.prepare("UPDATE research_queue SET status = 'interrupted' WHERE id = ?").run(item.id);
    pause(id);
    console.warn('[Research Queue]', (error as Error).message);
  } finally {
    draining.delete(id);
    if (retryDelay) setTimeout(() => kick(id), retryDelay).unref();
    else kick(id);
  }
}

function queueCurrentTask(id: string, task: NonNullable<ReturnType<typeof currentRecord>>, update?: ResearchProgress) {
  db.exec('BEGIN');
  try {
    if (update) {
      db.prepare("UPDATE research_tasks SET progress = ?, status = 'partial' WHERE id = ? AND session_id = ?")
        .run(JSON.stringify(update), task.id, id);
    }
    db.prepare(`INSERT INTO research_queue(id, session_id, text, mode, prompt) VALUES (?, ?, ?, 'queue', ?)
      ON CONFLICT(id) DO UPDATE SET status = 'pending' WHERE research_queue.session_id = excluded.session_id`)
      .run(task.id, id, task.goal, task.goal);
    db.prepare('DELETE FROM research_queue_pause WHERE session_id = ?').run(id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  kick(id);
}

export function listResearchAttention(): ResearchAttentionItem[] {
    const rows = db.prepare(`SELECT s.id AS sessionId, s.title AS sessionTitle, t.id AS taskId, d.value AS decision
      FROM research_tasks t JOIN sessions s ON s.id = t.session_id JOIN json_each(t.progress, '$.decisions') d
      WHERE s.archived_at IS NULL AND json_type(t.progress, '$.decisions') = 'array' AND
        (json_type(d.value, '$.answer') IS NOT NULL OR
          (s.orchestration = 'research' AND t.rowid = (SELECT MAX(rowid) FROM research_tasks WHERE session_id = s.id)))
      ORDER BY COALESCE(json_extract(d.value, '$.answer.at'), json_extract(d.value, '$.requestedAt')) DESC`).iterate() as unknown as
      Iterable<Omit<ResearchAttentionItem, 'decision'> & { decision: string }>;
    const items: ResearchAttentionItem[] = [...bookAttention(), ...listAssistantAttention()];
    for (const { decision, ...item } of rows) {
      const entry = JSON.parse(decision) as ResearchDecision;
      items.push({ ...item, decision: entry });
    }
    items.sort((a, b) => (b.decision.answer?.at ?? b.decision.requestedAt)
      .localeCompare(a.decision.answer?.at ?? a.decision.requestedAt));
    let history = 0;
    return items.filter(item => !item.decision.answer || history++ < 50);
}

export function registerResearchQueueRoutes(app: Express): void {
  app.get('/api/attention', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ items: listResearchAttention() });
  });

  app.use('/api/research/:sessionId', (req, res, next) => {
    const session = getSession(req.params.sessionId);
    if (session?.kind !== 'group' || session.orchestration !== 'research') {
      return res.status(404).json({ error: '请打开深度研究群。' });
    }
    if (session.archived_at && !['GET', 'HEAD'].includes(req.method)) {
      return res.status(409).json({ error: '请先取消归档，再继续研究' });
    }
    if (req.body?.permissionMode != null && req.body.permissionMode !== (session.permission_mode ?? 'default')) {
      return res.status(409).json({ error: '会话权限已变更，请刷新并核对后再继续研究。' });
    }
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/research/:sessionId', (req, res) => res.json(state(req.params.sessionId)));

  const assignments = '/api/research/:sessionId/assignments';
  app.get(assignments, (req, res) => res.json(assignmentState(req.params.sessionId)));
  app.post(assignments + '/remove', (req, res) => {
    const { key, scope, agent } = req.body ?? {};
    if (typeof key !== 'string' || typeof agent !== 'string' || (scope !== 'default' && scope !== 'once')) {
      return res.status(400).json({ error: '请选择要移除的分工。' });
    }
    if (!removeAssignment(req.params.sessionId, key, scope, agent)) return res.status(409).json({ error: '分工已变化，请刷新。' });
    revisions.set(req.params.sessionId, randomUUID());
    res.json(assignmentState(req.params.sessionId));
  });
  for (const decision of ['accept', 'dismiss'] as const) {
    app.post(assignments + '/:proposalId/' + decision, (req, res, next) => {
      const { sessionId, proposalId } = req.params;
      try {
        decideAssignmentProposal(getSession(sessionId)!, proposalId, decision);
        revisions.set(sessionId, randomUUID());
        res.json({ proposal: assignmentProposal(sessionId) });
      } catch (error) {
        if (error instanceof AssignmentConflict) res.status(409).json({ error: error.message });
        else next(error);
      }
    });
  }

  app.post('/api/research/:sessionId/delegation', (req, res) => {
    const id = req.params.sessionId;
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: '请选择是否开启长期委托。' });
    if (enabled) db.prepare('INSERT OR IGNORE INTO research_delegation(session_id) VALUES (?)').run(id);
    else db.prepare('DELETE FROM research_delegation WHERE session_id = ?').run(id);
    res.json(state(id));
  });

  app.post('/api/research/:sessionId/task/:taskId/decision/:decisionId', (req, res) => {
    const id = req.params.sessionId;
    const task = currentRecord(id);
    const decision = pendingResearchDecision(task?.progress);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 1000) return res.status(400).json({ error: '请填写答复，最多 1000 字。' });
    if (!task || task.id !== req.params.taskId || !decision || decision.id !== req.params.decisionId ||
        active.has(id) || draining.has(id)) {
      return res.status(409).json({ error: '这项决定暂时无法答复或已经处理。' });
    }
    queueCurrentTask(id, task, {
      ...task.progress,
      review: undefined,
      decisions: task.progress.decisions?.map(entry => entry.id === decision.id
        ? { ...entry, answer: { text, at: new Date().toISOString() } } : entry),
    });
    res.status(202).json(state(id));
  });

  app.post('/api/research/:sessionId/task/:taskId/continue', (req, res) => {
    const id = req.params.sessionId;
    const task = currentRecord(id);
    if (!task || task.id !== req.params.taskId) return res.status(404).json({ error: '找不到当前研究任务。' });
    const experiment = task.progress.experimentRequest;
    if (experiment && !experiment.reviewing && res.locals.device) return res.status(403).json({ error: '请在本机 Clab 继续实验。' });
    if (active.has(id) || draining.has(id) || task.status === 'complete' || pendingResearchDecision(task.progress) ||
        itemsFor(id).some(item => (item.id === task.id && item.status !== 'interrupted') || (item.mode === 'steer' && item.id !== task.id))) {
      return res.status(409).json({ error: '当前无法继续这项研究。' });
    }
    queueCurrentTask(id, task, experiment ? { ...task.progress, experimentIssue: undefined } : undefined);
    res.status(202).json(state(id));
  });

  app.post('/api/research/:sessionId/task/:taskId/evidence', (req, res) => {
    const id = req.params.sessionId;
    const task = currentRecord(id);
    if (!task || task.id !== req.params.taskId) return res.status(404).json({ error: '找不到当前研究任务。' });
    const { progress } = task;
    if (pendingResearchDecision(progress) || progress.experimentRequest || progress.experimentReportPending || !progress.reportDraft?.accepted || progress.reportDraft.through !== progress.lanes.length || !progress.reportMessageId ||
        active.has(id) || draining.has(id) || itemsFor(id).some(item => item.mode === 'steer' || (item.id === task.id && item.status !== 'interrupted'))) {
      return res.status(409).json({ error: '请在当前报告验收完成后更新证据。' });
    }
    const register = researchRegister(progress.lanes, progress.sourceRevisions);
    const source = register.sources.find(entry => entry.id === req.body?.sourceId);
    if (!source) return res.status(400).json({ error: '请选择报告中的研究来源。' });
    if (req.body?.version !== register.versions[source.id]) return res.status(409).json({ error: '证据版本已经变化，请刷新后再更新。' });
    const url = req.body?.url === undefined || req.body.url === '' ? source.url : researchSourceUrl(req.body.url);
    if (!url) return res.status(400).json({ error: '请输入可用的 HTTP 或 HTTPS 原文地址。' });
    queueCurrentTask(id, task, { ...progress, evidenceRefresh: { sourceId: source.id, url } });
    res.status(202).json(state(id));
  });

  app.post('/api/research/:sessionId/task/:taskId/experiment', (req, res) => {
    if (res.locals.device || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
      return res.status(403).json({ error: '实验脚本须从本机 Clab 运行。' });
    }
    const id = req.params.sessionId;
    const task = currentRecord(id);
    if (!task || task.id !== req.params.taskId) return res.status(404).json({ error: '找不到当前研究任务。' });
    const cwd = getSession(id)?.cwd;
    const mode = req.body?.mode;
    if (!cwd || (mode !== 'dependency' && mode !== 'full')) return res.status(400).json({ error: '请选择项目工作目录和实验重跑方式。' });
    const { progress } = task;
    if (pendingResearchDecision(progress) || (progress.experimentRequest && (mode !== 'full' || progress.experimentRequest.reviewing)) ||
        progress.evidenceRefresh || progress.experimentReportPending || (progress.reportDraft && !progress.reportDraft.accepted) ||
        active.has(id) || draining.has(id) || itemsFor(id).some(item => item.mode === 'steer' || (item.id === task.id && item.status !== 'interrupted'))) {
      return res.status(409).json({ error: '请先完成当前实验证据或研究报告的复核。' });
    }
    queueCurrentTask(id, task, { ...progress, experimentRequest: { cwd, mode }, experimentIssue: undefined });
    res.status(202).json(state(id));
  });

  app.get('/api/research/:sessionId/task/:taskId/experiment/:artifactId', (req, res) => {
    const task = currentRecord(req.params.sessionId);
    const artifact = task?.id === req.params.taskId && task.progress.experiment?.steps.flatMap(step => step.outputs)
      .find(output => output.id === req.params.artifactId && output.version === req.query.version);
    if (!artifact) return res.status(404).json({ error: '找不到该版本的实验产物。' });
    res.download(experimentBlob(researchExperimentStore, artifact.version), basename(artifact.path), { dotfiles: 'allow' });
  });

  app.post('/api/research/:sessionId/follow-up', (req, res) => {
    const id = req.params.sessionId;
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const mode = req.body?.mode;
    if (!text || text.length > 20000 || (mode !== 'queue' && mode !== 'steer')) {
      return res.status(400).json({ error: '请输入有效的研究任务。' });
    }
    if (submitAssignmentChat(getSession(id)!, text)) return res.json({ ...state(id), queued: false });
    const run = active.get(id);
    if (mode === 'steer' && (!run || run.steering || researchWaitingForDecision(id))) {
      return res.status(409).json({ error: '本轮已经结束或正在切换方向。' });
    }
    if (itemsFor(id).length >= 30) return res.status(409).json({ error: '研究队列已满。' });
    const prompt = mode === 'steer'
      ? `${run!.prompt}\n\n【最新方向修正】\n${text}\n\n沿用此前仍适用的要求，按以上最新方向重新规划和查证。`
      : text;
    const itemId = randomUUID();
    let selected: KbCitationRef[] | undefined;
    try { selected = selectedKnowledgeRefs(id, req.body?.knowledgePicks); }
    catch (error) { return res.status(400).json({ error: (error as Error).message }); }
    db.exec('SAVEPOINT enqueue_research');
    try {
      db.prepare('INSERT INTO research_queue(id, session_id, text, mode, prompt) VALUES (?, ?, ?, ?, ?)')
        .run(itemId, id, text, mode, prompt);
      if (selected) db.prepare('INSERT INTO research_queue_knowledge(item_id,citations) VALUES (?,?)')
        .run(itemId, JSON.stringify(selected));
      if (mode === 'steer' && run) {
        db.prepare('INSERT INTO research_steer_assignments(item_id,snapshot) VALUES (?,?)')
          .run(itemId, JSON.stringify({ teamProfile: run.progress.teamProfile ?? null, assignments: run.progress.assignments ?? {},
            blueprint: run.progress.blueprint && { ...run.progress.blueprint, workers: undefined, reviewers: undefined } }));
      }
      db.exec('RELEASE enqueue_research');
    } catch (error) {
      db.exec('ROLLBACK TO enqueue_research; RELEASE enqueue_research');
      throw error;
    }
    if (mode === 'steer' && run) {
      run.steering = true;
      run.abort();
    }
    kick(id);
    res.status(201).json({ ...state(id), queued: true });
  });

  app.delete('/api/research/:sessionId/queue/:itemId', (req, res) => {
    const { sessionId, itemId } = req.params;
    const result = db.prepare("DELETE FROM research_queue WHERE session_id = ? AND id = ? AND status != 'running'")
      .run(sessionId, itemId);
    if (!result.changes) return res.status(409).json({ error: '任务已开始或已移除。' });
    res.json(state(sessionId));
  });

  app.post('/api/research/:sessionId/resume', (req, res) => {
    const id = req.params.sessionId;
    const task = currentRecord(id);
    if (pendingResearchDecision(task?.progress)) return res.status(409).json({ error: '请先答复这项研究决定。' });
    if (res.locals.device && task?.progress.experimentRequest && !task.progress.experimentRequest.reviewing &&
        itemsFor(id).some(item => item.id === task.id)) return res.status(403).json({ error: '请在本机 Clab 继续实验。' });
    db.prepare("UPDATE research_queue SET status = 'pending' WHERE session_id = ? AND status = 'interrupted'").run(id);
    db.prepare('DELETE FROM research_queue_pause WHERE session_id = ?').run(id);
    kick(id);
    res.json(state(id));
  });

  app.post('/api/research/:sessionId/stop', (req, res) => {
    const id = req.params.sessionId;
    pause(id);
    const run = active.get(id);
    if (run) {
      run.steering = false;
      run.abort();
    }
    res.json(state(id));
  });
}
