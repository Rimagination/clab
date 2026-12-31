import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkflowRecovery, WorkflowRunDetail, WorkflowRunSummary } from '../shared/workflow-runs.js';
import { runWorkflow, type WorkflowDeps, type WorkflowOutcome } from './workflow.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reason = (error: unknown) => String((error as Error)?.message || error || '工作流已中断').slice(0, 500);
const summaries = "SELECT r.id, r.session_id AS sessionId, r.attempt, r.state, r.started AS startedAt, r.updated AS updatedAt, r.error," +
  " (SELECT count(*) FROM workflow_steps WHERE run_id=r.id AND state='complete') AS completed," +
  " (SELECT count(*) FROM workflow_steps WHERE run_id=r.id AND state<>'complete') AS pending FROM workflow_runs r";

export interface WorkflowInput {
  sessionId: string;
  source?: string;
  recovery?: WorkflowRecovery;
  // Effective settings from this request, never restored from a checkpoint.
  binding: { members: string[]; cwd: string; model?: string; permissionMode?: string; reasoningEffort?: string; scenarioId?: string };
}

/** Each irreversible hand-off is preceded by a committed SQLite write. No
 * automatic dispatch on startup, and no transaction spanning an Agent call. */
export class WorkflowRuns {
  constructor(private db: DatabaseSync) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS workflow_runs (" +
      "id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE," +
      "source TEXT NOT NULL, binding TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL," +
      "started INTEGER NOT NULL, updated INTEGER NOT NULL, pid INTEGER NOT NULL, error TEXT);" +
      "CREATE INDEX IF NOT EXISTS workflow_recent ON workflow_runs(session_id,updated DESC);" +
      "CREATE UNIQUE INDEX IF NOT EXISTS workflow_active ON workflow_runs(session_id) WHERE state='running';" +
      "CREATE TABLE IF NOT EXISTS workflow_steps (" +
      "run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE, sequence INTEGER NOT NULL," +
      "signature TEXT NOT NULL, member TEXT NOT NULL, phase TEXT NOT NULL, preview TEXT NOT NULL," +
      "state TEXT NOT NULL, result TEXT, error TEXT, PRIMARY KEY(run_id, sequence));"
    );
    // Do not steal a live run from another local process sharing this database.
    for (const row of db.prepare("SELECT DISTINCT pid FROM workflow_runs WHERE state='running'").all()) {
      try { process.kill(Number(row.pid), 0); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          db.prepare("UPDATE workflow_runs SET state='interrupted',error='主机服务已退出' WHERE state='running' AND pid=?")
            .run(row.pid);
        }
      }
    }
  }

  list(sessionId: string): WorkflowRunSummary[] {
    return this.db.prepare(summaries + ' WHERE session_id=? ORDER BY updated DESC,rowid DESC LIMIT 50')
      .all(sessionId) as unknown as WorkflowRunSummary[];
  }

  detail(sessionId: string, id: string): WorkflowRunDetail | undefined {
    const summary = this.db.prepare(summaries + ' WHERE session_id=? AND id=?').get(sessionId, id);
    if (!summary) return;
    const { source } = this.db.prepare('SELECT source FROM workflow_runs WHERE id=?').get(id)!;
    const steps = this.db.prepare('SELECT sequence, member, phase, preview, state, error FROM workflow_steps WHERE run_id=? ORDER BY sequence')
      .all(id);
    return { ...summary, source, steps } as unknown as WorkflowRunDetail;
  }

  start({ sessionId, source, recovery, binding }: WorkflowInput) {
    const db = this.db;
    const now = Date.now();
    const fingerprint = digest(binding);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare("SELECT 1 FROM workflow_runs WHERE session_id=? AND state='running'").get(sessionId)) {
        throw new Error('该群已有工作流正在运行。');
      }
      let id: string;
      let attempt = 1;
      if (recovery !== undefined) {
        if (!recovery || typeof recovery.runId !== 'string' || !Number.isSafeInteger(recovery.attempt)) throw new Error('恢复参数无效。');
        id = recovery.runId;
        const row = db.prepare('SELECT source,binding,state,attempt FROM workflow_runs WHERE id=? AND session_id=?').get(id, sessionId);
        if (!row || row.attempt !== recovery.attempt || !['failed', 'interrupted'].includes(String(row.state))) {
          throw new Error('工作流已变化或不可恢复，请刷新运行记录。');
        }
        if (row.binding !== fingerprint) throw new Error('成员、工作目录或执行设置已变化，请核对原会话。');
        if (recovery.confirmRetry !== true && db.prepare("SELECT 1 FROM workflow_steps WHERE run_id=? AND state<>'complete'").get(id)) {
          throw new Error('上次执行可能已经产生改动，请核对后明确确认重试。');
        }
        source = String(row.source);
        attempt = recovery.attempt + 1;
        db.prepare("UPDATE workflow_runs SET state='running',attempt=?,error=NULL,updated=?,pid=? WHERE id=?")
          .run(attempt, now, process.pid, id);
      } else {
        if (typeof source !== 'string' || !source.trim()) throw new Error('工作流脚本不能为空。');
        id = randomUUID();
        db.prepare("INSERT INTO workflow_runs (id,session_id,source,binding,state,attempt,started,updated,pid) VALUES (?,?,?,?,'running',1,?,?,?)")
          .run(id, sessionId, source, fingerprint, now, now, process.pid);
      }
      db.exec('COMMIT');
      return new WorkflowAttempt(db, id, source, attempt);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

/** Re-evaluate the saved local script. Match actual calls in invocation order,
 * not completion order. Completed results include memory reads and the separate
 * turns inside broadcast, relay and debate. Divergent replays stop closed. */
export class WorkflowAttempt {
  private sequence = 0;
  private outstanding = 0;
  private closed = false;
  private fault?: string;
  constructor(private db: DatabaseSync, readonly id: string, readonly source: string, readonly attempt: number) {}

  private begin(member: string, phase: string, prompt: string, round?: number) {
    if (this.closed || this.fault) throw new Error(this.fault || '工作流已经结束。');
    const position = ++this.sequence;
    const signature = digest([member, phase, prompt, round]);
    const row = this.db.prepare('SELECT signature,state,result FROM workflow_steps WHERE run_id=? AND sequence=?')
      .get(this.id, position);
    if (row) {
      if (row.signature !== signature) throw new Error('执行顺序或参数与原记录不一致，已停止恢复。');
      if (row.state === 'complete') return { position, cached: String(row.result) };
      this.db.prepare("UPDATE workflow_steps SET state='started',error=NULL WHERE run_id=? AND sequence=?").run(this.id, position);
    } else {
      this.db.prepare("INSERT INTO workflow_steps (run_id,sequence,signature,member,phase,preview,state) VALUES (?,?,?,?,?,?,'started')")
        .run(this.id, position, signature, member, phase, String(prompt).slice(0, 240));
    }
    this.outstanding++;
    return { position };
  }

  private finish(position: number, value: unknown, error?: string) {
    if (this.closed) throw new Error('工作流已中断，请核对原主机结果。');
    const result = this.db.prepare('UPDATE workflow_steps SET state=?,result=?,error=? WHERE run_id=? AND sequence=?')
      .run(error ? 'failed' : 'complete', error ? null : JSON.stringify(value), error ?? null, this.id, position);
    if (result.changes !== 1) throw new Error('运行记录已不可用。');
    this.outstanding--;
  }

  private fail(error: unknown, position?: number): never {
    this.fault ??= reason(error);
    if (position) this.finish(position, null, this.fault);
    throw new Error(this.fault);
  }

  close(state: 'interrupted' | 'failed' | 'complete' = 'interrupted', error?: string) {
    if (this.closed) return;
    this.closed = true;
    this.db.prepare("UPDATE workflow_runs SET state=?,error=?,updated=? WHERE id=? AND attempt=? AND state='running'")
      .run(state, error?.slice(0, 500) ?? null, Date.now(), this.id, this.attempt);
  }

  async execute(deps: WorkflowDeps, signal: AbortSignal, timeoutMs?: number): Promise<WorkflowOutcome> {
    const guarded: WorkflowDeps = {
      ...deps,
      runAgent: async (member, prompt, phase, round, material) => {
        let position: number | undefined;
        try {
          signal.throwIfAborted();
          const step = this.begin(member, phase, prompt, round);
          if (step.cached != null) return JSON.parse(step.cached);
          position = step.position;
          const answer = await deps.runAgent(member, prompt, phase, round, material);
          if (answer.status !== 'ok' || answer.error || answer.skipped) throw new Error(answer.error || '成员未完成执行。');
          this.finish(position, answer);
          return answer;
        } catch (err) { return this.fail(err, position); }
      },
      memorySearch: (query, limit) => {
        let position: number | undefined;
        try {
          signal.throwIfAborted();
          const step = this.begin('', 'memorySearch', query, limit);
          if (step.cached != null) return JSON.parse(step.cached);
          position = step.position;
          const hits = deps.memorySearch?.(query, limit) ?? [];
          this.finish(position, hits);
          return hits;
        } catch (err) { return this.fail(err, position); }
      },
    };
    try {
      const result = await runWorkflow(this.source, guarded, { timeoutMs });
      const unseen = this.db.prepare('SELECT 1 FROM workflow_steps WHERE run_id=? AND sequence>?').get(this.id, this.sequence);
      const error = this.fault || result.error || (signal.aborted ? '工作流已停止。' :
        this.outstanding ? '仍有未完成的成员调用，请核对后恢复。' :
        unseen ? '脚本没有到达原断点，已停止恢复。' : undefined);
      const ok = result.ok && !error;
      this.close(ok ? 'complete' : signal.aborted || this.outstanding ? 'interrupted' : 'failed', error);
      return { ...result, ok, error };
    } finally {
      this.close();
    }
  }
}
