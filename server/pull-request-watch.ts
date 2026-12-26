import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { Express } from 'express';
import db, { getSession } from './db.js';
import { githubOrigin, readPullRequest, readPullRequestComments, type PullRequestTarget } from './worktree-pull-request.js';
import { failedPullRequestCheck } from '../shared/worktree-review.js';
import type { PullRequestChange, PullRequestWatchItem } from '../shared/pull-request-watch.js';

const period = 120_000;
const base = '/api/pull-request-watches';

db.exec(`CREATE TABLE IF NOT EXISTS pull_request_watches (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL, directory TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL,
  snapshot TEXT NOT NULL, next_check INTEGER, failures INTEGER NOT NULL DEFAULT 0,
  notification_id TEXT, changes TEXT NOT NULL DEFAULT '[]',
  UNIQUE(session_id, workspace_id, repository, number)
)`);

type Watch = {
  id: string; session_id: string; workspace_id: string; repository: string; directory: string;
  number: number; snapshot: string; next_check: number | null; failures: number;
  notification_id: string | null; changes: string;
};

// Use the same origin as the review dialog. A client may select an existing session or
// managed worktree, never an arbitrary directory or remote for background gh calls.
function source(sessionId: string, workspaceId: string) {
  const workspace = workspaceId ? db.prepare(`SELECT owner_type,owner_id,session_id,base_dir FROM review_workspaces WHERE id=?`)
    .get(workspaceId) as { owner_type: string; owner_id: string; session_id: string | null; base_dir: string } | undefined : undefined;
  if (workspaceId && !workspace) return;
  const owner = workspace?.owner_type === 'group' ? workspace.owner_id : workspace?.session_id || sessionId;
  const session = owner && getSession(owner);
  if (!session || session.archived_at) return;
  const directory = workspace?.base_dir ?? session.cwd;
  if (directory) return { sessionId: session.id, directory: realpathSync(directory) };
}

// Keep only fingerprints and counts. Review text, logs and GitHub identities do
// not belong in the notification database or in an automatic Agent prompt.
const fingerprint = (entries: unknown[]) => createHash('sha256')
  .update(JSON.stringify(entries.map(entry => JSON.stringify(entry)).sort())).digest('hex');

export async function readWatchSnapshot(repo: PullRequestTarget, number: string, run?: Parameters<typeof readPullRequest>[2]) {
  const pr = await readPullRequest(repo, number, run);
  if (pr.number !== Number(number) || !['OPEN', 'CLOSED', 'MERGED'].includes(pr.state)) throw new Error('无法核实 PR 状态');
  const comments = pr.state === 'OPEN' ? await readPullRequestComments(repo, number, run) : [];
  const checks = pr.statusCheckRollup ?? [];
  return {
    state: pr.state, head: pr.headRefOid, conflict: pr.mergeStateStatus === 'DIRTY',
    checks: fingerprint(checks.map(item => [item.name ?? item.context, item.status, item.state, item.conclusion])),
    failed: checks.some(failedPullRequestCheck),
    reviews: fingerprint([pr.reviewDecision, ...(pr.latestReviews ?? [])]),
    comments: fingerprint(comments.flat()),
  };
}
type Snapshot = Awaited<ReturnType<typeof readWatchSnapshot>>;

function compare(previous: Snapshot, next: Snapshot): PullRequestChange[] {
  if (next.state !== 'OPEN') return [next.state === 'MERGED' ? 'merged' : 'closed'];
  const changes: PullRequestChange[] = [];
  if (previous.head !== next.head) changes.push('head');
  if (previous.checks !== next.checks) changes.push(next.failed ? 'failure' : 'checks');
  if (previous.comments !== next.comments) changes.push('comments');
  if (previous.reviews !== next.reviews) changes.push('reviews');
  if (next.conflict && !previous.conflict) changes.push('conflict');
  return changes;
}

function update(row: Watch, changes: PullRequestChange[], nextCheck: number | null, snapshot = row.snapshot, failures = 0) {
  // An acknowledgement may arrive while GitHub is being read. Leave it intact
  // when there is no new event. Deleting the watch invalidates this request.
  const id = changes.length ? randomUUID() : null;
  if (id && nextCheck) {
    const unread = db.prepare('SELECT changes FROM pull_request_watches WHERE id=? AND notification_id IS NOT NULL')
      .get(row.id) as { changes: string } | undefined;
    if (unread) {
      const previous: PullRequestChange[] = JSON.parse(unread.changes);
      const checksUpdated = changes.includes('checks') || changes.includes('failure');
      const remaining = previous.filter(change => !checksUpdated || (change !== 'checks' && change !== 'failure'));
      changes = [...new Set([...remaining, ...changes])];
    }
  }
  db.prepare(`UPDATE pull_request_watches SET snapshot=?, next_check=?, failures=?,
    notification_id=COALESCE(?,notification_id), changes=COALESCE(?,changes)
    WHERE id=? AND next_check IS NOT NULL`)
    .run(snapshot, nextCheck, failures, id, id ? JSON.stringify(changes) : null, row.id);
}

export function registerPullRequestWatchRoutes(app: Express, read = readWatchSnapshot) {
  app.get(base, (_req, res) => {
    const rows = db.prepare(`SELECT p.*,w.owner_id AS task_id,t.project_id FROM pull_request_watches p
      LEFT JOIN review_workspaces w ON w.id=p.workspace_id AND w.owner_type='task'
      LEFT JOIN project_tasks t ON t.id=w.owner_id ORDER BY p.rowid`).all() as Array<Watch & { task_id?: string; project_id?: string }>;
    const items: PullRequestWatchItem[] = rows.map(row => ({
      id: row.id, sessionId: row.session_id, workspaceId: row.workspace_id || undefined,
      taskId: row.task_id || undefined, projectId: row.project_id || undefined,
      repository: row.repository, number: row.number, active: row.next_check !== null,
      notificationId: row.notification_id || undefined, changes: JSON.parse(row.changes),
    }));
    res.set('Cache-Control', 'no-store').json({ items });
  });
  app.post(base, async (req, res) => {
    const { sessionId = '', workspaceId = '', repository, number, head } = req.body ?? {};
    if (typeof sessionId !== 'string' || typeof workspaceId !== 'string' || !!sessionId === !!workspaceId ||
      typeof repository !== 'string' || !Number.isSafeInteger(number) || number < 1 || number > 9999999999 ||
      typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head)) return res.status(400).json({ error: '请选择有效的会话和 PR。' });
    try {
      const target = source(sessionId, workspaceId);
      if (!target || await githubOrigin(target.directory) !== repository) throw new Error('工作区已变更，请重新打开 PR。');
      const snapshot = await read({ repository, directory: target.directory }, String(number));
      if (snapshot.state !== 'OPEN' || snapshot.head !== head) throw new Error('PR 已更新，请刷新后重新跟踪。');
      db.prepare(`INSERT INTO pull_request_watches
        (id,session_id,workspace_id,directory,repository,number,snapshot,next_check) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(session_id,workspace_id,repository,number) DO UPDATE SET
          id=excluded.id, directory=excluded.directory, snapshot=excluded.snapshot, next_check=excluded.next_check,
          failures=0, notification_id=NULL, changes='[]' WHERE next_check IS NULL`)
        .run(randomUUID(), target.sessionId, workspaceId, target.directory, repository, number, JSON.stringify(snapshot), Date.now() + period);
      res.json({ ok: true });
    } catch (error) { res.status(409).json({ error: (error as Error).message }); }
  });
  app.delete(base + '/:id', (req, res) => {
    db.prepare('DELETE FROM pull_request_watches WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  });
  app.post(base + '/:id/read', (req, res) => {
    const event = req.body?.notificationId;
    if (typeof event !== 'string') return res.sendStatus(400);
    db.prepare('DELETE FROM pull_request_watches WHERE id=? AND notification_id=? AND next_check IS NULL').run(req.params.id, event);
    db.prepare("UPDATE pull_request_watches SET notification_id=NULL,changes='[]' WHERE id=? AND notification_id=?").run(req.params.id, event);
    res.json({ ok: true });
  });

  async function check(row: Watch, now: number) {
    try {
      const target = source(row.session_id, row.workspace_id);
      if (!target || target.sessionId !== row.session_id || target.directory !== row.directory ||
        await githubOrigin(row.directory) !== row.repository) return update(row, ['moved'], null);
      const next = await read(row, String(row.number));
      update(row, compare(JSON.parse(row.snapshot), next), next.state === 'OPEN' ? now + period : null, JSON.stringify(next));
    } catch {
      const failures = row.failures + 1;
      if (failures >= 5) update(row, ['unavailable'], null);
      else update(row, [], now + period * failures, row.snapshot, failures);
    }
  }
  const pending = new Set<string>();
  return async (now = Date.now()) => {
    const due = db.prepare('SELECT * FROM pull_request_watches WHERE next_check<=? ORDER BY next_check').all(now) as Watch[];
    const available = Math.max(0, 3 - pending.size);
    await Promise.all(due.filter(row => !pending.has(row.id)).slice(0, available).map(async row => {
      pending.add(row.id);
      try { await check(row, now); } finally { pending.delete(row.id); }
    }));
  };
}

export function startPullRequestWatch(scan: () => Promise<void>) {
  const run = () => void scan().catch(error => console.warn('[PR watch] 读取跟踪列表失败', error));
  run();
  const timer = setInterval(run, 15_000);
  timer.unref();
  return () => clearInterval(timer);
}
