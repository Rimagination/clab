import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { DispatchTask, FleetJob, FleetJobState } from '../shared/fleet.js';
import type { OperationStatus } from '../shared/fleet-recovery.js';
import db, { withTransaction } from './db.js';
import { getAssistantControlHost } from './assistant-control.js';
import { postToTurnServer } from './conversation-turn.js';
import { runHub } from './run-hub.js';
import type { FleetTransport } from './fleet-transport.js';
import { dismissOperation, recordOperation } from './fleet-recovery.js';

// The SSH profile is a route, not the identity of the database containing receipts.
db.exec(`CREATE TABLE IF NOT EXISTS fleet_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS fleet_jobs (
  id TEXT PRIMARY KEY, hostId TEXT NOT NULL, hostName TEXT NOT NULL, peer TEXT NOT NULL,
  digest TEXT NOT NULL, agentId TEXT NOT NULL, cwd TEXT NOT NULL, message TEXT, title TEXT NOT NULL,
  created INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, sessionId TEXT, runId TEXT, done INTEGER NOT NULL DEFAULT 0
);`);
db.prepare('INSERT OR IGNORE INTO fleet_identity VALUES (1,?)').run(randomUUID());
export const dispatchPeer = String(db.prepare('SELECT id FROM fleet_identity').get()!.id);
const uuid = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
const terminal = new Set<FleetJobState>(['finished', 'failed', 'stopped', 'interrupted', 'deleted', 'cancelled']);
const runStates = new Set(['running', 'finished', 'failed', 'stopped', 'interrupted']);
type Job = Omit<FleetJob, 'offline'> & { peer: string; message: string | null; digest: string; done: number };
type Readout = { state: FleetJobState; sessionId?: string; runId?: string; busy?: boolean };
const get = (id: string) => db.prepare('SELECT * FROM fleet_jobs WHERE id=?').get(id) as Job | undefined;
const unfinished = () => db.prepare('SELECT * FROM fleet_jobs WHERE done=0 ORDER BY rowid').all() as unknown as Job[];

export function queuedTargetBusy() {
  return runHub.activeRuns().length >= 2 || !!db.prepare('SELECT 1 FROM fleet_dispatch_payloads LIMIT 1').get();
}

function save(id: string, result: Readout, reason?: FleetJob['reason']) {
  const done = terminal.has(result.state);
  withTransaction(() => {
    const changed = db.prepare(`UPDATE fleet_jobs SET state=?,reason=?,done=?,sessionId=coalesce(sessionId,?),
      runId=coalesce(runId,?),message=CASE WHEN ? THEN NULL ELSE message END WHERE id=? AND done=0`)
      .run(result.state, reason ?? null, +done, result.sessionId ?? null, result.runId ?? null,
        +(done || !!result.sessionId), id);
    if (changed.changes && done) dismissOperation('dispatch', id);
  });
}

export function registerFleetQueue(app: Express, fleet: FleetTransport, status: (id: string) => OperationStatus,
  digest: (task: DispatchTask) => string) {
  const seen = new Map<string, { peer: string; name: string }>();
  const link = (id: string) => id === 'local' ? { id, name: '本机', url: 'local' } : fleet.hosts().find(h => h.id === id);
  const pending = new Set<string>();
  const base = '/api/fleet/peer/dispatch';

  // Inspect only the original run. A later chat turn must never become a stop target.
  function inspect(input: Record<string, unknown>): Readout | undefined {
    const { id, peer, digest } = input;
    if (!uuid(id) || peer !== dispatchPeer || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return;
    const result = status(id);
    if (result.state === 'missing') return { state: 'missing', busy: queuedTargetBusy() };
    if (result.state === 'deleted') return { state: 'deleted' };
    const record = db.prepare('SELECT digest,messageId FROM fleet_dispatches JOIN fleet_dispatch_keys USING(id) WHERE id=?').get(id);
    if (!result.sessionId || record?.digest !== digest) return;
    const sessionId = result.sessionId;
    if (result.state === 'paused') return { state: 'paused', sessionId };
    const original = db.prepare("SELECT id FROM messages WHERE session_id=? AND role='user' ORDER BY rowid LIMIT 1").get(sessionId);
    if (!record.messageId || original?.id !== record.messageId) return { state: 'checking', sessionId };
    const run = db.prepare('SELECT id,status FROM runs WHERE session_id=? ORDER BY rowid LIMIT 1').get(sessionId);
    if (run && runStates.has(String(run.status))) {
      return { state: run.status as FleetJobState, runId: String(run.id), sessionId };
    }
    return { state: 'checking', sessionId };
  }

  app.post(base + '-inspect', (req, res) => {
    const result = inspect(req.body ?? {});
    if (!result) return res.sendStatus(409);
    res.json({ ...result, peer: dispatchPeer });
  });
  app.post(base + '-stop', (req, res) => {
    const result = inspect(req.body ?? {});
    if (result?.state !== 'running' || !result.runId || result.runId !== req.body.runId ||
        result.sessionId !== req.body.sessionId || !runHub.stop(result.runId)) return res.sendStatus(409);
    res.json({ success: true });
  });

  const call = async (job: Job, suffix: string, payload: object) => {
    if (job.hostId !== 'local') return fleet.request(job.hostId, base + suffix, payload);
    const host = getAssistantControlHost();
    if (!host) throw new Error();
    return postToTurnServer(host, base + suffix, payload, AbortSignal.timeout(25000));
  };
  const key = ({ id, digest, peer }: Job) => ({ id, digest, peer });
  async function read(job: Job): Promise<Readout | undefined> {
    const response = await call(job, '-inspect', key(job));
    if (!response.ok) { await response.body?.cancel(); return; }
    const data = await response.json() as Readout & { peer: string };
    if (data?.peer !== job.peer || !(runStates.has(data.state) ||
        ['checking', 'missing', 'paused', 'deleted'].includes(data.state))) return;
    if (data.state === 'missing') {
      if (job.sessionId || typeof data.busy !== 'boolean' || data.sessionId || data.runId) return;
    } else if (data.state !== 'deleted' && (!uuid(data.sessionId) || (job.sessionId && data.sessionId !== job.sessionId) ||
      (job.runId && data.runId !== job.runId) || ((runStates.has(data.state) || data.runId != null) && !uuid(data.runId)))) return;
    return data;
  }

  // An interrupted send is permanently read-only until the user explicitly opts
  // to retry the SAME key after the same database has confirmed it is missing.
  async function advance(job: Job) {
    const current = link(job.hostId);
    if (!current) return;
    const reason = (value: NonNullable<FleetJob['reason']>) => db.prepare('UPDATE fleet_jobs SET reason=? WHERE id=? AND done=0')
      .run(value, job.id);
    try {
      const receipt = await read(job);
      if (get(job.id)?.state !== job.state) return; // Cancelled during the read.
      if (!receipt) { reason('identity'); return; }
      if (receipt.state !== 'missing' || job.state !== 'queued') { save(job.id, receipt); return; }
      if (receipt.busy) { reason('busy'); return; }
      const live = link(job.hostId);
      if (!live || current.url !== live.url || !job.message) return;
      const claim = db.prepare("UPDATE fleet_jobs SET state='checking',reason=NULL WHERE id=? AND state='queued' AND done=0").run(job.id);
      if (!claim.changes) return;
      const response = await call(job, '', { id: job.id, agentId: job.agentId, cwd: job.cwd,
        message: job.message, expectedPeer: job.peer });
      await response.body?.cancel();
      const result = await read(job);
      if (!result) { reason('identity'); return; }
      if (result.state === 'missing' && [400, 409].includes(response.status)) save(job.id, { state: 'blocked' }, 'rejected');
      else save(job.id, result);
    } catch { reason('offline'); }
  }

  // One head per database, including aliases. Uncertain writes retain their
  // slot even when the link disappears. Reads never open an SSH connection.
  let cursor = 0;
  function tick() {
    const active = unfinished();
    const heads = new Map<string, Job>();
    for (const row of active) if (!heads.has(row.peer)) heads.set(row.peer, row);
    let slots = 3 - [...heads.values()].filter(row => row.state !== 'queued' && row.state !== 'blocked'
      || pending.has(row.id)).length;
    const jobs = [...heads.values()];
    const first = jobs.length ? cursor++ % jobs.length : 0;
    for (const row of [...jobs.slice(first), ...jobs.slice(0, first)]) {
      if (pending.has(row.id) || row.state === 'blocked' || !link(row.hostId)) continue;
      if (row.state === 'queued' && slots-- <= 0) continue;
      pending.add(row.id);
      void advance(row).catch(() => {}).finally(() => pending.delete(row.id));
    }
  }
  const timer = setInterval(() => { try { tick(); } catch { /* Keep the journal intact on database failure. */ } }, 5000);
  timer.unref();

  function enqueue(body: Record<string, unknown>) {
    const { id, hostId, agentId, cwd, message, peer } = body;
    if (!uuid(id) || typeof hostId !== 'string' || !uuid(peer) || typeof agentId !== 'string' || !agentId ||
        agentId.length > 256 || typeof cwd !== 'string' || !cwd.trim() || cwd.length > 4096 ||
        typeof message !== 'string' || !message.trim() || message.length > 16000) throw new Error('请检查派发内容。');
    const destination = hostId === 'local' ? { peer: dispatchPeer, name: '本机' } : seen.get(hostId);
    if (destination?.peer !== peer) throw new Error('请重新连接并核对目标工作区。');
    const hash = digest({ id, cwd, agentId, message });
    const prior = get(id);
    if (prior) {
      if (prior.digest !== hash || prior.peer !== peer || prior.hostId !== hostId) throw new Error('此派发编号已使用。');
      return;
    }
    const jobs = unfinished();
    if (jobs.length >= 64 || jobs.filter(j => j.peer === peer).length >= 16) throw new Error('派发队列已满。');
    if (jobs.some(j => j.peer === peer && j.digest === hash)) throw new Error('此任务已在队列中，请核对状态。');
    withTransaction(() => {
      recordOperation('dispatch', id, hostId, id, hash);
      db.prepare(`INSERT INTO fleet_jobs(id,hostId,hostName,peer,digest,agentId,cwd,message,title,created,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,'queued')`).run(id, hostId, destination.name, peer, hash, agentId, cwd, message,
          message.trim().replace(/\s+/g, ' ').slice(0, 66), Date.now());
      db.prepare('DELETE FROM fleet_jobs WHERE done=1 AND id IN (SELECT id FROM fleet_jobs WHERE done=1 ORDER BY rowid DESC LIMIT -1 OFFSET 50)').run();
    });
  }

  app.post('/api/fleet/queue', async (req, res) => {
    const { id, action } = req.body ?? {};
    try {
      if (action === 'add') enqueue(req.body);
      else if (action !== 'list') {
        const job = uuid(id) ? get(id) : undefined;
        if (!job || job.done) return res.status(409).json({ error: '任务状态已变化，请刷新。' });
        if (action === 'cancel' && ['queued', 'blocked'].includes(job.state)) save(id, { state: 'cancelled' });
        else if (pending.has(id)) throw new Error('正在核对回执，请稍后再试。');
        else if (action === 'retry' && ['blocked', 'missing'].includes(job.state) && job.message && link(job.hostId)) {
          save(id, { state: 'queued' }); // advance always inspects again before dispatch.
        } else if (action === 'stop' && job.state === 'running' && job.runId && job.runId === req.body.runId) {
          const response = await call(job, '-stop', { ...key(job), runId: job.runId, sessionId: job.sessionId });
          await response.body?.cancel();
          if (!response.ok) throw new Error('未能确认停止，请核对目标会话。');
        } else if (action === 'check' && !['queued', 'blocked'].includes(job.state)) {
          pending.add(id);
          try { await advance(job); }
          finally { pending.delete(id); }
        } else throw new Error('请先连接原工作区并核对任务状态。');
      }
      if (action !== 'list' && action !== 'check') tick();
      const rows = db.prepare(`SELECT id,hostId,hostName,peer,agentId,cwd,title,created,state,reason,sessionId,runId FROM fleet_jobs
        ORDER BY done, CASE WHEN done=0 THEN rowid ELSE -rowid END`).all();
      res.json(rows.map(({ peer, ...row }) => {
        const id = String(row.hostId);
        const known = seen.get(id);
        return { ...row, offline: !link(id) || (!!known && peer !== known.peer) };
      }));
    } catch (error) {
      res.status(409).json({ error: action === 'stop' ? '停止操作未确认，请核对目标会话。' : (error as Error).message });
    }
  });
  return {
    observe(id: string, peer: unknown) {
      const host = link(id);
      if (host && uuid(peer)) seen.set(id, { peer, name: host.name });
      else seen.delete(id);
    },
    conflicts(hostId: string, task: DispatchTask) {
      const peer = hostId === 'local' ? dispatchPeer : seen.get(hostId)?.peer;
      return (typeof task.id === 'string' && !!get(task.id)) || !!db.prepare(
        'SELECT 1 FROM fleet_jobs WHERE done=0 AND (hostId=? OR peer=?) AND digest=?'
      ).get(hostId, peer ?? '', digest(task));
    },
    tick,
    close: () => clearInterval(timer),
  };
}
