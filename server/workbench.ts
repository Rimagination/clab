import type { Express } from 'express';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import type { FileHit, MessageHit, WorkNotice } from '../shared/workbench.js';
import { openCodeRefusalOnly } from '../shared/failed-turn.js';
import db, { getMessagesBySession, getSession } from './db.js';
import { resolveInside } from './fs.js';
import { historySummary, visibleText, type HistorySourceRow } from './history.js';
import { closedPermissionIds, listPendingPermissionMeta, permissionVersion } from './agents/permissionMeta.js';
import { MessagingError, pendingQuestionSenders, pendingQuestionsFrom, sendSessionMessage } from './assistant/messaging.js';
import { nativeActivity } from './library/native-activity.js';
import { runHub } from './run-hub.js';
import { personalNotices } from './assistant/personal.js';
import { lastWorkflowCompletedAt } from './notify.js';

const skip = new Set(['.git', '.svn', 'node_modules', '.venv', '__pycache__', '.next', 'dist', 'target']);

// Never accept a root from the renderer. Skip links and stop walking as soon as a newer query replaces this one.
async function findFiles(root: string, q: string, cancelled: () => boolean) {
  const dirs = [''];
  const files: FileHit[] = [];
  let scanned = 0;
  for (const rel of dirs) {
    if (cancelled()) break;
    const dir = resolveInside(root, rel);
    if ('error' in dir) continue;
    try {
      for await (const entry of await opendir(dir.abs)) {
        if (++scanned > 20000 || files.length >= 60 || cancelled()) return { files, truncated: true };
        if (entry.isSymbolicLink() || skip.has(entry.name)) continue;
        const file = rel ? rel + '/' + entry.name : entry.name;
        if (entry.isDirectory()) dirs.push(file);
        else if (entry.isFile() && file.toLowerCase().includes(q)) {
          files.push({ name: entry.name, path: file, abs: path.join(dir.abs, entry.name), type: 'file' });
        }
      }
    } catch { /* Ignore folders that disappeared during traversal or cannot be read. */ }
  }
  return { files, truncated: false };
}

type Candidate = HistorySourceRow & Omit<MessageHit, 'text' | 'archived'> & { archivedAt?: string };

function findMessages(q: string, session: string, message: string, exclude: string) {
  // Parameterized literal substring search, including Chinese text, punctuation and SQL wildcards.
  const filters = [q && 'instr(lower(m.content),lower(?))', session && 's.id=?',
    message && 'm.id=?', exclude && 's.id<>?'].filter(Boolean);
  const rows = db.prepare(`SELECT m.id,m.content,m.blocks,m.role,m.created_at AS at,m.author_agent_id AS author,
      s.title AS sessionTitle,s.id AS sessionId,s.archived_at AS archivedAt
    FROM messages m JOIN sessions s ON s.id=m.session_id
    WHERE ${filters.join(' AND ')} ORDER BY m.created_at DESC,m.rowid DESC LIMIT 81`)
    .iterate(...[q, session, message, exclude].filter(Boolean)) as unknown as Iterable<Candidate>;
  const hits: MessageHit[] = [];
  for (const row of rows) {
    const text = visibleText(row);
    const index = text.toLowerCase().indexOf(q.toLowerCase());
    if (index < 0 || !text) continue;
    const start = Math.max(0, index - (message ? 1600 : 70));
    const end = start + (message ? 5000 : 250);
    hits.push({ id: row.id, sessionId: row.sessionId, sessionTitle: row.sessionTitle,
      at: row.at, author: row.author, role: row.role, archived: !!row.archivedAt,
      text: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '') });
    if (hits.length === 60) break;
  }
  return hits;
}

export function notices() {
  const active = new Set(runHub.activeRuns().map(run => run.sessionId));
  const items: WorkNotice[] = [];
  for (const sessionId of pendingQuestionSenders()) {
    const session = getSession(sessionId);
    if (!session || session.archived_at) continue;
    for (const q of pendingQuestionsFrom(sessionId)) {
      items.push({ kind: 'question', sessionId, id: q.questionId, title: session.title, detail: q.question, at: q.createdAt });
    }
  }
  const failed = db.prepare(`SELECT s.id AS sessionId, s.title, r.id, r.status AS kind,
    COALESCE(r.finished_at,r.started_at) AS at, seen.id AS seen,
    CASE WHEN r.status='failed' AND s.kind='direct' AND r.agent_id='opencode' THEN (
      SELECT substr(m.blocks,1,4096) FROM turn_usage u JOIN messages m ON m.id=u.message_id
      WHERE u.id=r.id AND m.session_id=r.session_id AND m.tool_calls IS NULL
    ) END AS openCodeBlocks
    FROM runs r JOIN sessions s ON s.id=r.session_id LEFT JOIN reviewed_runs seen ON seen.id=r.id
    WHERE s.archived_at IS NULL AND r.status IN ('failed','interrupted')
      AND r.id=(SELECT id FROM runs WHERE session_id=s.id ORDER BY started_at DESC,rowid DESC LIMIT 1)
    ORDER BY seen.id IS NOT NULL, r.started_at DESC LIMIT 100`).all() as unknown as (WorkNotice & { seen?: string; openCodeBlocks?: string })[];
  for (const { seen, openCodeBlocks, ...entry } of failed) {
    if (openCodeRefusalOnly(openCodeBlocks)) continue;
    if (!active.has(entry.sessionId)) items.push({ ...entry, resolved: !!seen });
  }
  const queues = db.prepare(`SELECT s.id AS sessionId,s.title,min(f.id) AS id,'queue' AS kind
    FROM chat_followups f JOIN sessions s ON s.id=f.session_id
    WHERE s.archived_at IS NULL AND f.state NOT IN ('ready','sent') GROUP BY s.id`).all() as unknown as WorkNotice[];
  for (const entry of queues) {
    if (!items.some(item => !item.resolved && item.sessionId === entry.sessionId && item.kind !== 'question')) items.push(entry);
  }
  return items;
}

export function outstandingApprovals() {
  const pending = new Map(listPendingPermissionMeta().map(meta => [meta.requestId, meta]));
  if (!pending.size) return [];
  return runHub.activeRuns().flatMap(run => (runHub.replay(run.runId, 0) ?? []).flatMap(event => {
    if (event.type !== 'permission_request') return [];
    const meta = pending.get(event.requestId);
    if (!meta || meta.sessionId !== run.sessionId) return [];
    return [{ ...event, sessionId: meta.sessionId, timestamp: meta.at }];
  }));
}

export function registerWorkbenchRoutes(app: Express) {
  db.exec('CREATE TABLE IF NOT EXISTS reviewed_runs(id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE)');
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_history(
    id TEXT PRIMARY KEY, state TEXT NOT NULL, title TEXT, at INTEGER NOT NULL
  )`);
  const history = () => db.prepare('SELECT id, state, title, at FROM inbox_history').all();
  const base = '/api/workbench';
  app.use(base, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.get(base + '/files', async (req, res) => {
    const session = getSession(String(req.query.sessionId ?? ''));
    if (!session?.cwd || session.archived_at) return res.sendStatus(409);
    const q = String(req.query.q ?? '').trim().toLowerCase().slice(0, 160);
    res.json(await findFiles(session.cwd, q, () => res.destroyed));
  });
  app.get(base + '/messages', (req, res) => {
    const { q = '', sessionId = '', messageId = '', exclude = '' } = req.query;
    if (typeof q !== 'string' || q.length > 160 || typeof sessionId !== 'string' || typeof messageId !== 'string' ||
        typeof exclude !== 'string' || !(q.trim() || sessionId || messageId)) return res.sendStatus(400);
    res.json({ hits: findMessages(q.trim(), sessionId, messageId, exclude) });
  });
  app.get(base + '/summary/:id', (req, res) => {
    const session = getSession(req.params.id);
    if (!session) return res.sendStatus(404);
    res.json({ text: historySummary(getMessagesBySession(session.id), { tokenBudget: 1400 }) });
  });
  app.get(base + '/approval-changes', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (String(permissionVersion()) === req.query.version) return res.status(204).end();
    res.json({ version: permissionVersion(), closed: closedPermissionIds() });
  });
  app.get(base + '/inbox', (_req, res) => {
    const external = nativeActivity().filter(item => item.state === 'waiting').map(item => ({
      kind: 'external', id: String(item.since), sessionId: 'native-monitor:' + item.id,
      title: (item.agent === 'codex' ? 'Codex' : 'Claude Code') + ' ' + item.id.slice(-6), at: new Date(item.since).toISOString(),
    }));
    res.json({ items: [...notices(), ...personalNotices(), ...external], approvals: outstandingApprovals(), history: history(),
      lastWorkflowCompletedAt });
  });
  // Never acknowledge a tool request or mutate the originating session from here.
  app.post(base + '/inbox/history', (req, res) => {
    const { state, ids, title } = req.body ?? {};
    if (!['ignored', 'handled', 'deleted', 'restore'].includes(state) ||
        !Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id || id.length > 2048) ||
        (state !== 'deleted' && ids.length !== 1) ||
        ((state === 'ignored' || state === 'handled') && typeof title !== 'string')) return res.sendStatus(400);
    if (state === 'restore') {
      db.prepare("DELETE FROM inbox_history WHERE id=? AND state='ignored'").run(ids[0]);
    } else if (state === 'deleted') {
      // The exact list confirmed by the user. Items arriving during confirmation survive.
      db.prepare(`INSERT OR REPLACE INTO inbox_history(id,state,title,at)
        SELECT value,'deleted',NULL,0 FROM json_each(?)`).run(JSON.stringify(ids));
    } else {
      db.prepare(`INSERT INTO inbox_history(id,state,title,at) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state,title=excluded.title,at=excluded.at
        WHERE inbox_history.state='ignored' AND excluded.state='handled'`)
        .run(ids[0], state, title.slice(0, 256), Date.now());
    }
    res.json({ history: history() });
  });
  app.post(base + '/review/:runId', (req, res) => {
    const session = getSession(String(req.body?.sessionId ?? ''));
    if (!session || session.archived_at) return res.sendStatus(404);
    const result = db.prepare(`INSERT OR IGNORE INTO reviewed_runs(id)
      SELECT id FROM runs WHERE id=? AND session_id=? AND status IN ('failed','interrupted')`)
      .run(req.params.runId, session.id);
    res.sendStatus(result.changes ? 200 : 409);
  });
  app.post(base + '/questions/:id', async (req, res) => {
    const id = String(req.body?.sessionId ?? '');
    const q = pendingQuestionsFrom(id).find(item => item.questionId === req.params.id);
    if (!q) return res.sendStatus(409);
    const text = req.body?.text;
    if (typeof text !== 'string' || !text.trim() || text.length > 6000) return res.sendStatus(400);
    try {
      const result = await sendSessionMessage({ callerSessionId: q.toSessionId, isAdminCaller: false,
        toSessionId: id, message: '【用户在 Clab 待办中的答复】\n' + text.trim(), questionId: q.questionId });
      res.json(result);
    } catch (error) {
      if (error instanceof MessagingError) return res.status(error.status).json({ error: error.message });
      throw error;
    }
  });
}
