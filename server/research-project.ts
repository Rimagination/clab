import { createHash } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import db, { getSession } from './db.js';
import { localManagement } from './local-access.js';
import { researchExperimentStore, researchQueueState } from './research-queue.js';
import { bindReportClaims, reportSentences } from './research-report.js';
import { researchRegister, researchSourceUrl } from './research-evidence.js';
import { checkProjectFiles, projectArchive, projectFileBytes } from './research-project-export.js';
import { artifactCitation } from '../shared/research-experiment.js';
import { isResearchGreeting, type ResearchProgress, type ResearchSource } from '../shared/research-queue.js';
import type { ClaimReview, ResearchClaim, ResearchProjectSummary, ResearchProjectTask, ResearchProjectView } from '../shared/research-project.js';

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const path = '/api/research/:sessionId/project';

function projectTask(sessionId: string, summary: ResearchProjectSummary, state: ReturnType<typeof researchQueueState>): ResearchProjectTask {
  const row = db.prepare('SELECT progress FROM research_tasks WHERE id=? AND session_id=?').get(summary.id, sessionId)!;
  const progress = JSON.parse(String(row.progress)) as ResearchProgress;
  const { plan, lanes, reportDraft, sourceRevisions, experiment, decisions, experimentIssue, teamProfile,
    controllerAgentId, assignments, review: assessment } = progress;
  const register = researchRegister(lanes, sourceRevisions, experiment);
  const originals = researchRegister(lanes);
  const quote = (record: ResearchSource) => ({
    ...record, url: researchSourceUrl(record.url) ?? '',
  });
  const sources = register.sources.filter(source => !source.artifact).map(({ id }) => {
    const version = register.versions[id];
    const previous: { version: string; records: ResearchSource[] }[] = [];
    const keys = new Set(reportDraft?.claims?.flatMap(c => Object.keys(c.versions).filter(k =>
      k.split('.')[0] === id && c.versions[k] !== register.versions[k])));
    if (keys.size) {
      const revisions = sourceRevisions ?? [];
      for (let index = 0; index < revisions.length && keys.size; index++) {
        if (revisions[index].sourceId !== id) continue;
        const old = index ? researchRegister(lanes, revisions.slice(0, index)) : originals;
        for (const key of keys) {
          const bound = old.versions[key];
          if (!bound || !reportDraft?.claims?.some(c => c.versions[key] === bound)) continue;
          previous.push({ version: bound, records: old.packets.flatMap(p =>
            p.records.filter(r => r.id === key || r.ref === key).map(quote)) });
          keys.delete(key);
        }
      }
    }
    return { id, version, previous: previous.length ? previous : undefined,
      records: register.packets.flatMap(packet => packet.records.filter(record => record.id === id).map(quote)) };
  });
  const available = new Set(sources.flatMap(s => s.records.flatMap(r =>
    r.url && r.excerpt.trim() ? [s.id, r.ref] : [])));
  const steps = experiment?.steps ?? [];
  const producers = new Map(steps.flatMap(step => step.outputs.map(output => [artifactCitation(output.id), { step, output }] as const)));
  const data = new Map(experiment?.data.map(input => [input.id, input.version]));
  const bound = reportDraft?.claims ?? (progress.directAnswer ? bindReportClaims(progress.directAnswer, register.versions) : []);
  const bindings = new Map(bound.map(claim => [claim.start, claim]));
  const notes = db.prepare('SELECT claim_key, verdict, note, reviewed_at AS reviewedAt FROM research_claim_reviews WHERE task_id=?')
    .all(summary.id) as unknown as (ClaimReview & { claim_key: string })[];
  const reviewed = new Map(notes.map(({ claim_key, ...note }) => [claim_key, note]));
  const body = reportDraft?.body ?? progress.directAnswer ?? '';

  const claims: ResearchClaim[] = [];
  for (const span of reportSentences(body)) {
    const text = body.slice(span.start, span.end).trim();
    if (!text || /^#{1,6}[ \t]+[^\n]+$/.test(text) || /^[-*_\s]+$/.test(text)) continue;
    const saved = bindings.get(span.start);
    const inherited = saved?.end === span.end ? saved.inherited ?? [] : [];
    const citations = [...span.citations, ...inherited].map(id => ({
      ...(inherited.includes(id) && { inherited: true }),
      id, bound: saved?.end === span.end ? saved.versions[id] : undefined, current: register.versions[id],
    }));
    // Trace all upstream producers, not just the immediate plotting script.
    const used = new Set<string>();
    let missing = false;
    function trace(id: string) {
      const product = producers.get(id);
      if (!product) { if (!available.has(id)) missing = true; return; }
      const { step, output } = product;
      if (output.kind === 'table' && !output.excerpt?.trim()) missing = true;
      if (used.has(step.id)) return;
      used.add(step.id);
      for (const [input, version] of Object.entries(step.inputs)) {
        if (data.has(input)) {
          if (data.get(input) !== version) missing = true;
        } else {
          const upstream = artifactCitation(input);
          if (producers.get(upstream)?.output.version !== version) missing = true;
          trace(upstream);
        }
      }
    }
    for (const { id } of citations) trace(id);
    const lineage = steps.filter(step => used.has(step.id));
    const state: ResearchClaim['state'] = !citations.length ? 'uncited'
      : missing || citations.some(c => !c.current) ? 'missing'
      : citations.some(c => c.bound && c.current !== c.bound) ? 'stale'
      : citations.some(c => !c.bound) ? 'unversioned'
      : citations.every(c => producers.get(c.id)?.output.kind === 'figure') ? 'figureOnly' : 'linked';
    // Manual sign-off follows the exact claim, excerpts and computational inputs.
    // Replacing a plot script invalidates sign-off even if its pixels are unchanged.
    const key = fingerprint([summary.id, span.start, text, citations, lineage.map(s =>
      [s.id, s.signature, s.scriptVersion, s.inputs, s.runtime?.binaryVersion])]);
    claims.push({ key, text, state, start: span.start, end: span.end, citations, steps: lineage.map(s => s.id), review: reviewed.get(key) });
  }

  const current = state.task?.id === summary.id ? state.task : undefined;
  const idle = !state.active && !state.items.some(i => i.mode === 'steer' || (i.id === summary.id && i.status !== 'interrupted'));
  return {
    ...summary, current: !!current, revision: fingerprint([row.progress, summary.status, notes]),
    controllerAgentId, assignments, teamProfile, plan, assessment, decisions, sources, claims,
    changes: reportDraft?.changes, dependencies: reportDraft?.dependencies, dispatch: progress.dispatch,
    lanes: lanes.map(({ agentId, scope, evidence, failed, followUp }, index) => ({
      agentId, scope, failed, followUp, gaps: evidence.gaps,
      sourceIds: [...new Set(originals.packets[index].records.map(r => r.id))],
    })),
    report: reportDraft ? { body, accepted: !!reportDraft.accepted, issue: reportDraft.issue, messageId: progress.reportMessageId }
      : progress.directAnswer ? { body, direct: true, accepted: false } : undefined,
    experiment, experimentIssue, experimentPending: current?.experimentPending,
    canRefreshEvidence: idle && !!current?.canRefreshEvidence,
    canRunExperiment: idle && !!current?.canRunExperiment,
    canContinue: idle && !!current && current.status !== 'complete' && !current.decision,
  };
}

export function readResearchProject(sessionId: string, taskId?: string): ResearchProjectView | undefined {
  const session = getSession(sessionId);
  if (!session || session.kind !== 'group' || session.orchestration !== 'research' || session.archived_at) return;
  const state = researchQueueState(sessionId);
  const tasks = (db.prepare(
    'SELECT t.id,t.goal,t.status,m.created_at AS createdAt FROM research_tasks t ' +
    'JOIN messages m ON m.id=t.id AND m.session_id=t.session_id WHERE t.session_id=? ORDER BY t.rowid DESC'
  ).all(sessionId) as unknown as ResearchProjectSummary[]).filter(t => !isResearchGreeting(t.goal));
  const summary = tasks.find(task => task.id === (taskId ?? state.task?.id));
  if (taskId && !summary) return;
  return {
    sessionId, active: state.active, queueLength: state.items.length, paused: state.paused,
    tasks, task: summary && projectTask(sessionId, summary, state),
  };
}

export function registerResearchProjectRoutes(app: Express) {
  db.exec('CREATE TABLE IF NOT EXISTS research_claim_reviews (' +
    'task_id TEXT NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE, claim_key TEXT NOT NULL, ' +
    'verdict TEXT NOT NULL, note TEXT NOT NULL, reviewed_at TEXT NOT NULL, PRIMARY KEY(task_id, claim_key))');
  app.use(path, localManagement, (_req, res, next) => {
    if (res.locals.device) return res.sendStatus(403);
    next();
  });

  app.get(path, (req, res) => {
    const target = req.query.taskId;
    if (target !== undefined && typeof target !== 'string') return res.sendStatus(400);
    const view = readResearchProject(req.params.sessionId, target);
    if (!view) return res.status(404).json({ error: '研究任务已不可用。' });
    res.json(view);
  });

  function selected(req: Request, res: Response) {
    const { taskId, revision } = req.method === 'GET' ? req.query : req.body ?? {};
    const sessionId = String(req.params.sessionId);
    const task = typeof taskId === 'string' && readResearchProject(sessionId, taskId)?.task;
    if (!task || task.revision !== revision) {
      res.status(409).json({ error: '项目版本已变化，请刷新后重试。' });
      return;
    }
    return task;
  }

  app.post(path + '/review', (req, res) => {
    const task = selected(req, res);
    if (!task) return;
    const { key, verdict, note } = req.body;
    const claim = task.claims.find(c => c.key === key);
    if (!claim || !['confirmed', 'disputed', 'clear'].includes(verdict) ||
        typeof note !== 'string' || note.length > 2000 || (verdict === 'disputed' && !note.trim()) ||
        (verdict === 'confirmed' && claim.state !== 'linked')) {
      return res.status(400).json({ error: '请核对证据和复核意见。缺少对应版本或只有图件时不能确认。' });
    }
    if (verdict === 'clear') db.prepare('DELETE FROM research_claim_reviews WHERE task_id=? AND claim_key=?').run(task.id, key);
    else db.prepare('INSERT INTO research_claim_reviews VALUES (?,?,?,?,?) ON CONFLICT(task_id,claim_key) DO UPDATE SET ' +
      'verdict=excluded.verdict,note=excluded.note,reviewed_at=excluded.reviewed_at')
      .run(task.id, key, verdict, note.trim(), new Date().toISOString());
    res.json({ ok: true });
  });

  app.get(path + '/file', async (req, res) => {
    const task = selected(req, res);
    if (!task) return;
    const { kind, id } = req.query;
    const step = task.experiment?.steps.find(s => s.id === id);
    const artifact = task.experiment?.steps.flatMap(s => s.outputs).find(a => a.id === id);
    const file = kind === 'script' && step ? { path: step.script, version: step.scriptVersion, kind: 'source' as const }
      : kind === 'artifact' && artifact ? { ...artifact, kind: 'artifact' as const } : undefined;
    if (!file || file.version !== req.query.version) return res.sendStatus(404);
    try {
      const bytes = await projectFileBytes(researchExperimentStore, file);
      if (kind === 'script') {
        const max = 128 * 1024;
        return res.json({ text: bytes.subarray(0, max).toString('utf8'), truncated: bytes.length > max });
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.attachment(file.path.split('/').at(-1)).type('application/octet-stream').send(bytes);
    } catch { res.status(409).json({ error: '该版本的文件缺失、过大或校验失败。' }); }
  });

  app.post(path + '/check', async (req, res) => {
    const task = selected(req, res);
    if (!task) return;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const checks = await checkProjectFiles(task, researchExperimentStore, getSession(req.params.sessionId)?.cwd, controller.signal);
      if (!res.destroyed && selected(req, res)) res.json({ checks });
    } catch {
      if (!res.destroyed) res.status(409).json({ error: '文件核对未完成，请刷新后重试。' });
    }
  });

  app.post(path + '/export', async (req, res) => {
    const task = selected(req, res);
    if (!task) return;
    const cwd = getSession(req.params.sessionId)?.cwd;
    try {
      const bytes = await projectArchive(task, researchExperimentStore, cwd, req.body.includeData === true);
      if (!selected(req, res)) return;
      res.attachment('clab-research.zip').type('application/zip').send(bytes);
    } catch (error) {
      const message = (error as Error).message;
      res.status(409).json({ error: message.startsWith('交付包') ? message : '交付包中的文件缺失或校验失败，请核对版本后重试。' });
    }
  });
}
