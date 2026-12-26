import { createHash } from 'node:crypto';
import type { Express } from 'express';
import type { OperationKind, OperationStatus, PendingOperation } from '../shared/fleet-recovery.js';
import db from './db.js';
import type { FleetTransport } from './fleet-transport.js';

// Controller journal. No prompt, package, authentication token or working directory.
// A lost HTTP response must survive the window and server both being restarted.
db.exec('CREATE TABLE IF NOT EXISTS fleet_unconfirmed (' +
  'id TEXT PRIMARY KEY, kind TEXT NOT NULL, hostId TEXT NOT NULL, peerId TEXT NOT NULL, ' +
  'scope TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE, created INTEGER NOT NULL)');

type Operation = PendingOperation & { peerId: string; kind: OperationKind; scope: string; fingerprint: string };
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const scopeOf = (hostId?: string, sessionId?: string) => sessionId ? hash([hostId, sessionId]) : '';

export function recordOperation(kind: OperationKind, id: string, hostId: string, peerId: string, digest: string,
  source?: { sourceHostId: string; sessionId: string }) {
  const scope = scopeOf(source?.sourceHostId, source?.sessionId);
  const fingerprint = hash([kind, hostId, scope, digest]);
  const result = db.prepare('INSERT OR IGNORE INTO fleet_unconfirmed VALUES(?,?,?,?,?,?,?)')
    .run(id, kind, hostId, peerId, scope, fingerprint, Date.now());
  if (!result.changes) throw new Error('上次请求尚未核对，请先查看回执，避免重复提交。');
}

export function dismissOperation(kind: OperationKind, id: string) {
  db.prepare('DELETE FROM fleet_unconfirmed WHERE id=? AND kind=?').run(id, kind);
}

function validStatus(value: unknown): value is OperationStatus {
  const data = value as OperationStatus;
  return !!data && ['missing', 'pending', 'complete', 'paused', 'interrupted', 'deleted'].includes(data.state)
    && (data.sessionId === undefined || (typeof data.sessionId === 'string' && /^[a-f0-9-]{36}$/.test(data.sessionId)))
    && (!['complete', 'paused'].includes(data.state) || !!data.sessionId)
    && (data.cwd == null || typeof data.cwd === 'string') && (data.branch == null || typeof data.branch === 'string');
}

export function registerOperationRecovery(app: Express, kind: OperationKind, fleet: FleetTransport,
  localStatus: (id: string) => OperationStatus) {
  const base = kind === 'dispatch' ? '/api/fleet' : '/api/session-transfer';
  const peerPath = base + (kind === 'dispatch' ? '/peer/dispatch-status' : '/peer/status');
  app.post(peerPath, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (typeof req.body?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(req.body.id)) return res.sendStatus(400);
    res.json(localStatus(req.body.id));
  });
  app.post(base + '/receipts', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { action, sourceHostId, sessionId, id } = req.body ?? {};
    if (action === 'list') {
      const scope = kind === 'dispatch' ? '' : scopeOf(sourceHostId, sessionId);
      const immediate = kind === 'dispatch' ? ' AND id NOT IN (SELECT id FROM fleet_jobs)' : '';
      return res.json(db.prepare('SELECT id,hostId,created FROM fleet_unconfirmed WHERE kind=? AND scope=?' + immediate + ' ORDER BY created DESC')
        .all(kind, scope));
    }
    if (typeof id !== 'string') return res.sendStatus(400);
    if (action === 'dismiss') {
      if (kind === 'dispatch' && db.prepare('SELECT 1 FROM fleet_jobs WHERE id=? AND done=0').get(id)) {
        return res.status(409).json({ error: '请在派发队列中管理此任务。' });
      }
      dismissOperation(kind, id);
      return res.json({ success: true });
    }
    const op = db.prepare('SELECT * FROM fleet_unconfirmed WHERE kind=? AND id=?').get(kind, id) as Operation | undefined;
    if (!op || action !== 'check') return res.status(404).json({ error: '回执记录不存在，请刷新。' });
    try {
      if (op.hostId === 'local') return res.json(localStatus(op.peerId));
      const response = await fleet.request(op.hostId, peerPath, { id: op.peerId });
      const data = await response.json();
      if (!response.ok || !validStatus(data)) throw new Error();
      const { state, sessionId, cwd, branch } = data;
      res.json({ state, sessionId, cwd, branch });
    } catch {
      res.status(502).json({ error: '无法核对回执，请重新连接原工作区并检查版本。此次查询未重发请求。' });
    }
  });
}
