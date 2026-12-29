import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import db, { getSession, updateSession } from './db.js';
import { registry } from './agents/registry.js';
import { assembleAgentContext } from './context-assembler.js';
import { resolveStoredModelForAgent } from './model-routing.js';
import { runOrchestration } from './orchestrator.js';
import { createTurnRunner } from './turn-runner.js';
import { renderResearchEvidence } from './research-evidence.js';
import { clearResearchAssignmentDefaults, restoreResearchAssignmentDefaults } from './group-assignments.js';
import { applyBookVersion, bookHistory, registerBookComparison, rollbackBookVersion } from './research-book-comparison.js';
import type { BookTeamVersion } from '../shared/research-book-comparison.js';
import { GROUP_MEMORY_LIMIT } from '../shared/group-memory.js';
import { GROUP_TURN_IDLE_TIMEOUT_MS } from '../shared/timing.js';
import type { ResearchProgress } from '../shared/research-queue.js';
import {
  RESEARCH_MODELS, RESEARCH_ROLES, RESEARCH_TASK_LIMIT, TRIAL_VARIANTS,
  type ResearchAgent, type ResearchBatch, type ResearchTeamDraft, type ResearchTeamProfile,
  type ResearchTeamState, type ResearchTeamVersion, type ResearchTrialCell, type TrialVariant,
} from '../shared/research-team.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS research_teams (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    draft TEXT,
    profile TEXT
  );
  CREATE TABLE IF NOT EXISTS research_batches (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS research_batches_session ON research_batches(session_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS research_team_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL,
    variant TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    UNIQUE(batch_id, variant)
  );
  CREATE TABLE IF NOT EXISTS research_profile_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    profile TEXT,
    assignments TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS research_history_session ON research_profile_history(session_id, id DESC);
`);

const activeBatches = new Map<string, AbortController>();

function readTeam(id: string) {
  return db.prepare('SELECT draft, profile FROM research_teams WHERE session_id = ?').get(id) as
    { draft: string | null; profile: string | null } | undefined;
}

export function getResearchTeamProfile(id: string): ResearchTeamProfile | undefined {
  const data = readTeam(id)?.profile;
  return data ? JSON.parse(data) : undefined;
}

function previousProfile(id: string) {
  return db.prepare('SELECT id, profile, assignments FROM research_profile_history WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(id) as
    { id: number; profile: string | null; assignments: string } | undefined;
}

function writeProfile(id: string, profile: string | null) {
  db.prepare(`INSERT INTO research_teams(session_id, profile) VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET profile = excluded.profile`).run(id, profile);
}

function setProfile(id: string, profile: ResearchTeamProfile | null) {
  const next = profile ? JSON.stringify(profile) : null;
  const previous = readTeam(id)?.profile ?? null;
  // Also used inside the batch learning transaction.
  db.exec('SAVEPOINT research_profile_change');
  try {
    const assignments = clearResearchAssignmentDefaults(id);
    if (previous !== next || Object.keys(assignments).length > 0) {
      db.prepare('INSERT INTO research_profile_history(session_id, profile, assignments) VALUES (?, ?, ?)')
        .run(id, previous, JSON.stringify(assignments));
      writeProfile(id, next);
    }
    db.exec('RELEASE research_profile_change');
  } catch (error) {
    db.exec('ROLLBACK TO research_profile_change; RELEASE research_profile_change');
    throw error;
  }
}

function versionInfo(row: { id: number; snapshot: string }): ResearchTeamVersion | BookTeamVersion {
  return { ...JSON.parse(row.snapshot), id: row.id };
}

function state(id: string): ResearchTeamState {
  const team = readTeam(id);
  const versions = (db.prepare('SELECT id, snapshot FROM research_team_versions ORDER BY id DESC').all() as
    { id: number; snapshot: string }[]).map(versionInfo);
  return {
    draft: team?.draft ? JSON.parse(team.draft) : null,
    profile: team?.profile ? JSON.parse(team.profile) : null,
    versions: versions.filter(version => version.kind !== 'book'),
    bookVersions: versions.filter(version => version.kind === 'book'),
    bookRollbackId: bookHistory(id)?.id ?? null,
    rollbackId: previousProfile(id)?.id ?? null,
    readiness: { codex: ready('codex'), gemini: ready('gemini') },
    batches: db.prepare(`SELECT id, created_at AS createdAt, status FROM research_batches
      WHERE session_id = ? ORDER BY created_at DESC LIMIT 30`).all(id) as ResearchTeamState['batches'],
  };
}

function ready(agent: string) {
  return registry.get(agent)?.status.availability === 'ready';
}

function validateDraft(input: unknown): ResearchTeamDraft | null {
  const draft = input as Partial<ResearchTeamDraft> | null;
  const codex = draft?.models?.codex;
  const gemini = draft?.models?.gemini;
  if (typeof codex !== 'string' || !/^gpt-[a-z\d][a-z\d._-]{0,90}$/i.test(codex) ||
      typeof gemini !== 'string' || !/^gemini-[a-z\d][a-z\d._-]{0,90}$/i.test(gemini)) return null;
  const variants = {} as ResearchTeamDraft['variants'];
  for (const variant of TRIAL_VARIANTS) {
    const roles = draft?.variants?.[variant];
    if (!roles) return null;
    variants[variant] = {} as ResearchTeamProfile['roles'];
    for (const { id } of RESEARCH_ROLES) {
      if (roles[id] !== 'codex' && roles[id] !== 'gemini') return null;
      variants[variant][id] = roles[id];
    }
  }
  return { models: { codex, gemini }, variants };
}

function writeDraft(id: string, config: ResearchTeamDraft) {
  db.prepare(`INSERT INTO research_teams(session_id, draft) VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET draft = excluded.draft`).run(id, JSON.stringify(config));
}

function readBatch(id: string, batchId: string): ResearchBatch | undefined {
  const row = db.prepare('SELECT data FROM research_batches WHERE session_id = ? AND id = ?').get(id, batchId) as
    { data: string } | undefined;
  return row ? JSON.parse(row.data) : undefined;
}

function writeBatch(batch: ResearchBatch) {
  db.prepare('UPDATE research_batches SET status = ?, data = ? WHERE id = ?')
    .run(batch.status, JSON.stringify(batch), batch.id);
}

function stopped(batch: ResearchBatch) {
  batch.status = 'stopped';
  for (const cell of batch.cells) {
    if (cell.status === 'running' || cell.status === 'pending') cell.status = 'stopped';
  }
  writeBatch(batch);
}

// Expired in-process runs cannot resume provider sessions after the host restarts.
for (const row of db.prepare("SELECT data FROM research_batches WHERE status = 'running'").all() as { data: string }[]) {
  stopped(JSON.parse(row.data));
}

async function runCell(batch: ResearchBatch, cell: ResearchTrialCell, session: NonNullable<ReturnType<typeof getSession>>, abort: AbortSignal) {
  const id = randomUUID();
  const roles = batch.config.variants[cell.variant];
  const members = [...new Set(Object.values(roles))];
  const signal = AbortSignal.any([abort, AbortSignal.timeout(30 * 60_000)]);
  const abortAgents = () => members.forEach(agent => registry.abort(agent, id));
  const started = performance.now();
  cell.status = 'running';
  writeBatch(batch);
  signal.addEventListener('abort', abortAgents, { once: true });

  let outcome: 'complete' | 'partial' = 'partial';
  const progress: ResearchProgress = { plan: [], lanes: [] };
  const errors: string[] = [];
  const prompt = `${batch.tasks[cell.taskIndex]}\n\n【验收标准】\n${batch.criteria}`;
  const turn = createTurnRunner({
    session: { id, group_memory: session.group_memory, scenario_id: session.scenario_id, cwd: session.cwd },
    cwd: session.cwd ?? undefined,
    reasoningEffort: session.reasoning_effort ?? undefined,
    triggerPrompt: prompt, pinnedModels: batch.config.models,
    permissionMode: 'plan', signal, researchTrial: true, emitBlocks: () => {}, idleTimeoutMs: GROUP_TURN_IDLE_TIMEOUT_MS,
  });

  try {
    await runOrchestration({
      mode: 'research', members, prompt, signal, researchRoles: roles, researchProgress: progress,
      maxTurns: Math.min(Math.max(Number(process.env.CLAB_GROUP_MAX_TURNS) || 8, 1), 30),
      saveResearchProgress: (_progress, result) => { if (result) outcome = result; },
      publishResearchReport: (_messageId, markdown) => { cell.report = markdown.slice(0, 32_000); return true; },
    }, {
      note: text => { if (text.includes('尚未就绪')) errors.push(text); },
      displayName: agent => RESEARCH_MODELS[agent as ResearchAgent] ?? agent,
      isUsable: ready, canSearch: () => true,
      runAgent: async (agent, input, phase, round, format) => {
        const context = assembleAgentContext({ agentId: agent, name: RESEARCH_MODELS[agent as ResearchAgent],
          mode: 'research', phase, round, memberCount: members.length });
        // Keep the model assignment fixed throughout the test and collect usage of every phase.
        const result = await turn.runAgent(agent, context ? `${context}\n\n${input}` : input, phase, round, format);
        if (typeof result.tokens === 'number' && Number.isFinite(result.tokens) && result.tokens >= 0) {
          cell.tokens = (cell.tokens ?? 0) + result.tokens;
        } else {
          cell.missingUsage = (cell.missingUsage ?? 0) + 1;
        }
        cell.elapsedMs = Math.round(performance.now() - started);
        if (result.error) errors.push(result.error);
        if (phase !== 'research-report' || result.status !== 'ok' || !result.text.trim()) {
          writeBatch(batch);
          return result;
        }
        cell.report = (format?.(result.text) ?? result.text).slice(0, 32_000);
        writeBatch(batch);
        return { ...result, messageId: id };
      },
    });
    if (!cell.report && progress.lanes.some(lane => lane.evidence.sources.length)) {
      cell.report = progress.lanes.map(lane => renderResearchEvidence(lane.evidence)).join('\n\n').slice(0, 32_000);
    }
    cell.status = signal.aborted ? 'stopped'
      : cell.report ? outcome : errors.length ? 'failed' : 'partial';
    if (!cell.report) cell.assessment = 'fail';
  } catch (err) {
    cell.status = 'failed';
    cell.assessment = 'fail';
    errors.push((err as Error).message);
  } finally {
    signal.removeEventListener('abort', abortAgents);
    cell.elapsedMs = Math.round(performance.now() - started);
    if (!abort.aborted && signal.aborted) errors.push('本项运行超时');
    if (errors.length) cell.error = errors.at(-1)?.slice(0, 360);
    writeBatch(batch);
  }
}

async function runBatch(batch: ResearchBatch, session: NonNullable<ReturnType<typeof getSession>>, control: AbortController) {
  try {
    for (const cell of batch.cells) {
      if (control.signal.aborted || !getSession(session.id)) break;
      await runCell(batch, cell, session, control.signal);
    }
    if (control.signal.aborted) stopped(batch);
    else {
      batch.status = 'complete';
      writeBatch(batch);
    }
  } finally {
    activeBatches.delete(session.id);
  }
}

export function registerResearchTeamRoutes(app: Express) {
  const base = '/api/research/:sessionId/team';
  app.use(base, (req, res, next) => {
    const session = getSession(req.params.sessionId);
    if (session?.kind !== 'group' || session.orchestration !== 'research') return res.sendStatus(404);
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.get(base, (req, res) => res.json(state(req.params.sessionId)));
  registerBookComparison(app, base);

  app.post(`${base}/draft`, (req, res) => {
    const config = validateDraft(req.body);
    if (!config) return res.status(400).json({ error: '请填写 GPT 和 Gemini 的具体模型 ID，并为每个环节选择成员。' });
    writeDraft(req.params.sessionId, config);
    res.json(state(req.params.sessionId));
  });

  app.post(`${base}/reset`, (req, res) => {
    setProfile(req.params.sessionId, null);
    res.json(state(req.params.sessionId));
  });

  app.post(`${base}/batches/:batchId/publish`, (req, res) => {
    const { sessionId, batchId } = req.params;
    const batch = readBatch(sessionId, batchId);
    if (!batch) return res.sendStatus(404);
    const variant: TrialVariant = req.body?.variant;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!TRIAL_VARIANTS.includes(variant) || !name || name.length > 60) {
      return res.status(400).json({ error: '请选择组合并填写 1 至 60 字的版本名。' });
    }
    const cells = batch.cells.filter(cell => cell.variant === variant);
    const passed = cells.filter(cell => cell.assessment === 'pass').length;
    if (batch.status !== 'complete' || !batch.cells.every(cell => cell.assessment) || !passed) {
      return res.status(409).json({ error: '请先验收全部结果，再发布有达标任务的组合。' });
    }
    if (!batch.published?.[variant]) {
      const reported = cells.flatMap(cell => typeof cell.tokens === 'number' ? [cell.tokens] : []);
      const snapshot: Omit<ResearchTeamVersion, 'id'> = {
        name, profile: { models: batch.config.models, roles: batch.config.variants[variant] },
        passed, tasks: cells.length,
        elapsedMs: cells.every(cell => typeof cell.elapsedMs === 'number')
          ? cells.reduce((time, cell) => time + cell.elapsedMs!, 0) : undefined,
        tokens: reported.length ? reported.reduce((sum, value) => sum + value, 0) : undefined,
        usageIncomplete: reported.length !== cells.length || cells.some(cell => cell.missingUsage),
      };
      db.exec('BEGIN');
      try {
        const row = db.prepare('INSERT INTO research_team_versions(batch_id, variant, snapshot) VALUES (?, ?, ?)')
          .run(batchId, variant, JSON.stringify(snapshot));
        batch.published = { ...batch.published, [variant]: Number(row.lastInsertRowid) };
        writeBatch(batch);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    res.json({ batch, team: state(sessionId) });
  });

  app.post(`${base}/versions/:version/apply`, (req, res) => {
    const { sessionId, version } = req.params;
    if (!/^[1-9]\d*$/.test(version)) return res.sendStatus(404);
    const row = db.prepare('SELECT id, snapshot FROM research_team_versions WHERE id = ?').get(version) as
      { id: number; snapshot: string } | undefined;
    if (!row) return res.sendStatus(404);
    const published = versionInfo(row);
    if (published.kind === 'book') {
      const error = applyBookVersion(sessionId, published);
      return error ? res.status(409).json({ error }) : res.json(state(sessionId));
    }
    const profile = published.profile;
    const members = JSON.parse(getSession(sessionId)!.agent_ids ?? '[]') as string[];
    const missing = [...new Set(Object.values(profile.roles))].filter(agent => !members.includes(agent));
    if (missing.length) {
      return res.status(409).json({ error: `请先在群设置中添加 ${missing.map(agent => RESEARCH_MODELS[agent]).join('、')}。` });
    }
    setProfile(sessionId, { ...profile, versionId: row.id });
    res.json(state(sessionId));
  });

  app.post(`${base}/versions/rollback`, (req, res) => {
    const { sessionId } = req.params;
    if (req.body?.kind === 'book') {
      if (!rollbackBookVersion(sessionId, req.body.rollbackId)) return res.status(409).json({ error: '书稿分工已变动，请刷新后重试。' });
      return res.json(state(sessionId));
    }
    const previous = previousProfile(sessionId);
    if (!previous || previous.id !== req.body?.rollbackId) {
      return res.status(409).json({ error: '本群分工已变动，请重新打开智能体协作查看。' });
    }
    db.exec('BEGIN');
    try {
      writeProfile(sessionId, previous.profile);
      restoreResearchAssignmentDefaults(sessionId, JSON.parse(previous.assignments));
      db.prepare('DELETE FROM research_profile_history WHERE id = ? AND session_id = ?').run(previous.id, sessionId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.json(state(sessionId));
  });

  app.post(`${base}/batches`, (req, res) => {
    const id = req.params.sessionId;
    if (activeBatches.has(id)) return res.status(409).json({ error: '课题组已有一批任务正在运行。' });
    const session = getSession(id)!;
    const config = validateDraft(req.body?.config);
    if (!config) return res.status(400).json({ error: '请填写 GPT 和 Gemini 的具体模型 ID。' });
    if (RESEARCH_ROLES.every(({ id }) => config.variants.A[id] === config.variants.B[id])) {
      return res.status(400).json({ error: '请至少改变一个环节的分工。' });
    }
    const members = [...new Set(TRIAL_VARIANTS.flatMap(variant => Object.values(config.variants[variant])))];
    const missing = members.filter(agent => !ready(agent));
    if (missing.length) return res.status(409).json({ error: `请先在通讯录让 ${missing.map(agent => RESEARCH_MODELS[agent]).join('、')} 就绪。` });
    for (const agent of members) {
      if (resolveStoredModelForAgent(agent, config.models[agent]) !== config.models[agent]) {
        return res.status(400).json({ error: `${config.models[agent]} 当前不可用，请核对模型 ID。` });
      }
    }
    const tasks = req.body?.tasks as unknown;
    const criteria = typeof req.body?.criteria === 'string' ? req.body.criteria.trim() : '';
    if (!Array.isArray(tasks) || !tasks.length || tasks.length > RESEARCH_TASK_LIMIT ||
        tasks.some(task => typeof task !== 'string' || !task.trim() || task.length > 2000) || !criteria || criteria.length > 2000) {
      return res.status(400).json({ error: `请填写验收标准和 1–${RESEARCH_TASK_LIMIT} 项任务，每项最多 2000 字。` });
    }
    const prompts = tasks.map((task: string) => task.trim());
    if (new Set(prompts).size !== prompts.length) return res.status(400).json({ error: '批次中有重复任务。' });
    const batch: ResearchBatch = {
      id: randomUUID(), createdAt: Date.now(), config, tasks: prompts, criteria, status: 'running',
      cells: prompts.flatMap((_, taskIndex) => (taskIndex % 2 ? [...TRIAL_VARIANTS].reverse() : TRIAL_VARIANTS)
        .map(variant => ({ taskIndex, variant, status: 'pending' }))),
    };
    writeDraft(id, config);
    db.prepare('INSERT INTO research_batches (id, session_id, created_at, status, data) VALUES (?, ?, ?, ?, ?)')
      .run(batch.id, id, batch.createdAt, batch.status, JSON.stringify(batch));
    const control = new AbortController();
    activeBatches.set(id, control);
    void runBatch(batch, session, control).catch(error => {
      console.error('[Research Team]', (error as Error).message);
      stopped(batch);
    });
    res.status(201).json(batch);
  });

  app.get(`${base}/batches/:batchId`, (req, res) => {
    const batch = readBatch(req.params.sessionId, req.params.batchId);
    if (!batch) return res.sendStatus(404);
    res.json(batch);
  });

  app.post(`${base}/batches/:batchId/stop`, (req, res) => {
    const batch = readBatch(req.params.sessionId, req.params.batchId);
    if (!batch || batch.status !== 'running') return res.sendStatus(409);
    activeBatches.get(req.params.sessionId)?.abort();
    res.sendStatus(202);
  });

  app.post(`${base}/batches/:batchId/assess`, (req, res) => {
    const batch = readBatch(req.params.sessionId, req.params.batchId);
    if (!batch || batch.status === 'running' || batch.learned || batch.published) return res.sendStatus(409);
    const { taskIndex, variant, assessment } = req.body ?? {};
    const cell = batch.cells.find(item => item.taskIndex === taskIndex && item.variant === variant);
    if (!cell?.report || (assessment !== 'pass' && assessment !== 'fail')) return res.sendStatus(400);
    cell.assessment = assessment;
    writeBatch(batch);
    res.json(batch);
  });

  app.post(`${base}/batches/:batchId/learn`, (req, res) => {
    const id = req.params.sessionId;
    const batch = readBatch(id, req.params.batchId);
    const { variant, useAsDefault } = req.body ?? {};
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (variant !== 'A' && variant !== 'B' || !text || text.length > 1200) {
      return res.status(400).json({ error: '请选择验证过的分工，并写下经验和适用条件。' });
    }
    if (!batch || batch.status !== 'complete' || batch.learned || batch.cells.some(cell => !cell.assessment) ||
      !batch.cells.some(cell => cell.variant === variant && cell.assessment === 'pass')) {
      return res.status(409).json({ error: '请先验收全部结果，所选组合须至少有一项达标。' });
    }
    const session = getSession(id)!;
    const roles = batch.config.variants[variant as keyof ResearchTeamDraft['variants']];
    const passed = batch.cells.filter(cell => cell.variant === variant && cell.assessment === 'pass').length;
    const assignments = RESEARCH_ROLES.map(({ id, label }) => `${label}由 ${batch.config.models[roles[id]]} 负责`).join('，');
    const memory = [session.group_memory?.trim(), `【课题组验证经验】${passed}/${batch.tasks.length} 项达标。\n${assignments}。\n${text}`].filter(Boolean).join('\n\n');
    if (memory.length > GROUP_MEMORY_LIMIT) return res.status(409).json({ error: '协作指令已超出长度限制，请精简后再追加。' });
    const profile: ResearchTeamProfile = { models: batch.config.models, roles };
    db.exec('BEGIN');
    try {
      updateSession(id, { group_memory: memory });
      if (useAsDefault === true) {
        setProfile(id, profile);
      }
      batch.learned = { variant, text };
      writeBatch(batch);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.json({ batch, groupMemory: memory, profile: getResearchTeamProfile(id) ?? null });
  });
}
