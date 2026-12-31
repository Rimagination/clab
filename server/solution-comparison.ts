import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Express } from 'express';
import db, { createSession, getMessage, getSession, withTransaction, type DbSession } from './db.js';
import { dataDirPath } from './paths.js';
import { registry } from './agents/registry.js';
import { loadHiddenAgentIds } from './agents/hiddenAgents.js';
import { getAssistantControlHost } from './assistant-control.js';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.js';
import { deliverConversationTurn, type TurnServer } from './conversation-turn.js';
import { resolveModelForAgent } from './model-routing.js';
import { isFailedAssistantRow } from './history.js';
import { turnChangedPathsForMessage } from './turn-files.js';
import { createWorktrees, git, type WorktreeSlot } from './worktree.js';
import { rememberWorktree, linkReviewWorkspace } from './worktree-review.js';
import type { SolutionBatch, SolutionStatus, SolutionVariant } from '../shared/solution-comparison.js';

const route = '/api/sessions/:sessionId/solutions';

// Results refer to the exact original reply. Later turns, edits or removal of a
// child session cannot silently substitute another answer in a comparison.
db.exec(`CREATE TABLE IF NOT EXISTS solution_batches (
  id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL, created_at INTEGER NOT NULL, base_commit TEXT, adopted_id TEXT
);
CREATE INDEX IF NOT EXISTS solutions_by_source ON solution_batches(source, created_at);
CREATE TABLE IF NOT EXISTS solution_variants (
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES solution_batches(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  message_id TEXT, status TEXT NOT NULL, error TEXT
);
CREATE INDEX IF NOT EXISTS solutions_by_batch ON solution_variants(batch_id);
UPDATE solution_variants SET status='interrupted' WHERE status IN ('preparing','running');`);

type VariantRow = {
  id: string; agentId: string; sessionId: string | null; messageId: string | null;
  status: SolutionStatus; error: string | null; workspaceId: string | null; branch: string | null;
};

function agentsFor(source: DbSession) {
  const hidden = new Set(loadHiddenAgentIds());
  const members: string[] = source.kind === 'group' ? JSON.parse(source.agent_ids || '[]') : [source.agent_id];
  return registry.list().filter(agent => agent.capabilities.includes('chat') && !hidden.has(agent.id) &&
    (agent.status.availability === 'ready' || agent.status.availability === 'unknown'))
    .map(agent => ({ id: agent.id, name: agent.name, ready: agent.status.availability === 'ready' }))
    .sort((a, b) => Number(b.ready) - Number(a.ready) || Number(members.includes(b.id)) - Number(members.includes(a.id)));
}

async function baseline(cwd: string | null) {
  if (!cwd) return null;
  const top = await git(['rev-parse', '--show-toplevel'], cwd);
  if (!top.ok) return null;
  const [dir, current] = await Promise.all([realpath(top.stdout.trim()).catch(() => null), realpath(cwd).catch(() => null)]);
  if (!dir || !current || path.relative(dir, current)) return null;
  const head = await git(['rev-parse', '--verify', 'HEAD^{commit}'], dir);
  return head.ok ? { dir, head: head.stdout.trim() } : null;
}

function exactReply(sessionId: string | null, messageId?: string | null) {
  const reply = messageId && getMessage(messageId);
  if (reply && reply.role === 'assistant' && reply.session_id === sessionId &&
    reply.content.trim() && !isFailedAssistantRow(reply)) return reply;
}

function loadBatch(source: string, id: string): SolutionBatch | undefined {
  const batch = db.prepare(`SELECT id,prompt,created_at AS createdAt,base_commit AS baseCommit,adopted_id AS adoptedId
    FROM solution_batches WHERE id=? AND source=?`).get(id, source) as Omit<SolutionBatch, 'variants'> | undefined;
  if (!batch) return;
  const rows = db.prepare(`SELECT v.id,v.agent_id AS agentId,v.session_id AS sessionId,v.message_id AS messageId,
      v.status,v.error,w.id AS workspaceId,w.branch FROM solution_variants v
      LEFT JOIN review_workspaces w ON w.owner_type='session' AND w.owner_id=v.id AND w.session_id=v.session_id
      WHERE v.batch_id=? ORDER BY v.rowid`).all(id) as VariantRow[];
  const variants = rows.map((row): SolutionVariant => {
    const reply = row.status === 'ready' ? exactReply(row.sessionId, row.messageId) : undefined;
    const checks = reply ? db.prepare(`SELECT COALESCE(NULLIF(label,''),kind) AS label,status,workspace_version AS version FROM verifications
      WHERE session_id=? AND message_id=? ORDER BY created_at DESC`).all(reply.session_id, reply.id) as SolutionVariant['checks'] : [];
    return {
      id: row.id, agentId: row.agentId, sessionId: row.sessionId, error: row.error ?? undefined,
      status: row.status === 'ready' && !reply ? 'removed' : row.status,
      messageId: reply?.id, answer: reply?.content, model: reply?.model ?? undefined,
      durationMs: reply?.duration_ms ?? undefined, checks,
      files: reply ? turnChangedPathsForMessage(reply.session_id, reply.id) : [],
      workspaceId: row.workspaceId ?? undefined, branch: row.branch ?? undefined,
    };
  });
  return { ...batch, variants };
}

async function execute(host: TurnServer, source: DbSession, base: Awaited<ReturnType<typeof baseline>>,
  prompt: string, agentId: string, id: string, index: number) {
  try {
    let slot: WorktreeSlot | undefined;
    let cwd: string;
    if (base) {
      // Each variant gets a separate batch even when the same agent is used
      // twice. Never fall back to the original folder after checkout failure.
      const checkout = await createWorktrees(base.dir, [agentId], id, undefined, base.head);
      slot = checkout.slots.get(agentId);
      if (!slot || slot.baseCommit !== base.head) throw new Error(checkout.failures[0]?.reason || '创建独立工作树失败');
      cwd = slot.dir;
    } else {
      cwd = path.join(dataDirPath, 'solutions', id);
      await mkdir(cwd, { recursive: true });
    }
    const current = getSession(source.id);
    if (!current || current.archived_at || current.cwd !== source.cwd || current.permission_mode !== source.permission_mode ||
        current.orchestration !== source.orchestration) {
      throw new Error('原会话已变更，未启动此方案。');
    }
    const now = new Date().toISOString();
    const session = withTransaction(() => {
      const child = createSession({
        id, title: `${String.fromCharCode(65 + index)}  ${prompt.replace(/\s+/g, ' ').slice(0, 55)}`,
        model: resolveModelForAgent(agentId) ?? '', agent_id: agentId, sdk_session_id: null,
        kind: 'direct', agent_ids: null, orchestration: null, reasoning_effort: null, scenario_id: null,
        permission_mode: source.permission_mode === 'plan' || source.orchestration === 'research' || source.id === ASSISTANT_SESSION_ID ? 'plan' : 'default',
        system_prompt: null, cwd, created_at: now, updated_at: now,
      });
      if (slot && base) {
        rememberWorktree('session', id, { baseDir: base.dir }, slot);
        linkReviewWorkspace(cwd, id);
      }
      db.prepare("UPDATE solution_variants SET status='running',session_id=? WHERE id=?").run(id, id);
      return child;
    });
    const outcome = await deliverConversationTurn(host, session, prompt);
    if (outcome.error) throw new Error(outcome.error);
    const reply = exactReply(id, outcome.messageId);
    if (!reply) throw new Error('未收到本次执行的有效回复。');
    db.prepare("UPDATE solution_variants SET status='ready',message_id=? WHERE id=?").run(reply.id, id);
  } catch (error) {
    db.prepare("UPDATE solution_variants SET status='failed',error=? WHERE id=?").run(String((error as Error).message).slice(0, 1200), id);
  }
}

export function registerSolutionComparisonRoutes(app: Express) {
  app.get(route, async (req, res) => {
    const source = getSession(req.params.sessionId);
    if (!source) return res.status(404).json({ error: '会话不存在' });
    const history = db.prepare(`SELECT id,substr(prompt,1,100) AS prompt,created_at AS createdAt FROM solution_batches
      WHERE source=? ORDER BY created_at DESC`).all(source.id);
    const base = await baseline(source.cwd);
    res.json({ agents: agentsFor(source), history, baseCommit: base?.head ?? null });
  });

  app.get(route + '/:id', (req, res) => {
    const batch = loadBatch(req.params.sessionId, req.params.id);
    if (!batch) return res.status(404).json({ error: '对比记录不存在' });
    res.set('Cache-Control', 'no-store').json(batch);
  });

  app.post(route, async (req, res) => {
    const { prompt, agentIds, baseCommit } = req.body ?? {};
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12000 ||
      !Array.isArray(agentIds) || agentIds.length < 2 || agentIds.length > 4 ||
      !(baseCommit === null || typeof baseCommit === 'string' && baseCommit.length > 0)) {
      return res.status(400).json({ error: '请输入任务，并选择 2 至 4 个方案及工作方式。' });
    }
    const source = getSession(req.params.sessionId);
    if (!source || source.archived_at) return res.status(409).json({ error: '请先打开可用会话。' });
    const host = getAssistantControlHost();
    if (!host) return res.status(503).json({ error: '本机服务尚未就绪。' });
    const agents = agentsFor(source);
    if (agentIds.some(value => !agents.some(agent => agent.id === value))) {
      return res.status(400).json({ error: '请重新选择可用的 Agent。' });
    }
    const base = baseCommit ? await baseline(source.cwd) : null;
    if (baseCommit && base?.head !== baseCommit) return res.status(409).json({ error: '基准提交已变更，请重新打开对比。' });
    const id = randomUUID();
    const ids = agentIds.map(() => randomUUID());
    withTransaction(() => {
      db.prepare('INSERT INTO solution_batches (id,source,prompt,created_at,base_commit) VALUES (?,?,?,?,?)')
        .run(id, source.id, prompt.trim(), Date.now(), baseCommit);
      const insert = db.prepare("INSERT INTO solution_variants (id,batch_id,agent_id,status) VALUES (?,?,?,'preparing')");
      ids.forEach((child, index) => insert.run(child, id, agentIds[index]));
    });
    ids.forEach((child, index) => void execute(host, source, base, prompt.trim(), agentIds[index], child, index));
    res.status(202).json({ id });
  });

  app.post(route + '/:id/adopt', (req, res) => {
    const { sessionId, id } = req.params;
    const batch = loadBatch(sessionId, id);
    const choice = batch?.variants.find(item => item.id === req.body?.variantId);
    if (!choice || choice.status !== 'ready' || !choice.answer || choice.messageId !== req.body?.messageId ||
      batch?.variants.some(item => item.status === 'running' || item.status === 'preparing') ||
      getSession(sessionId)?.archived_at || (batch?.adoptedId && batch.adoptedId !== choice.id)) {
      return res.status(409).json({ error: '该版本不可采纳，或已有选定方案，请刷新后重试。' });
    }
    db.prepare('UPDATE solution_batches SET adopted_id=? WHERE id=? AND source=?').run(choice.id, id, sessionId);
    res.json({ answer: choice.answer, adoptedId: choice.id });
  });
}
