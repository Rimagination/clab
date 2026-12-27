import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Express } from 'express';
import db, { createSession, getMessagesBySession, getProject, getProjectTask, getSession, updateSession, withTransaction } from './db.js';
import { existsSync, realpathSync } from 'node:fs';
import { checkoutKey, gitWriting, occupyWorkspace, reserveGitWrite, reserveSessionMove, sessionMoving, workspaceRunning } from './workspace-activity.js';
import { historySummary } from './history.js';
import { isSessionWorkActive } from './run-hub.js';
import { createWorktrees, git, worktreeArgs, worktreeRootOf, type WorktreeBatch, type WorktreeSlot } from './worktree.js';
import { changeWorkspaceIndex, commitStagedWorkspace, readWorkspaceFile, readWorkspaceIndex } from './worktree-index.js';
import { createWorkspacePullRequest, githubOrigin, githubRepository, readPullRequestInput, registerPullRequestReview } from './worktree-pull-request.js';
import type { ReviewWorkspace, WorkspaceChanges } from '../shared/worktree-review.js';

type Owner = 'group' | 'task' | 'session';
type Workspace = {
  id: string; owner_type: Owner; owner_id: string; agent_id: string; directory: string;
  base_dir: string; branch: string; base_commit: string; session_id: string | null; merged: number;
};

db.exec(`CREATE TABLE IF NOT EXISTS review_workspaces (
  id TEXT PRIMARY KEY, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  directory TEXT NOT NULL UNIQUE, base_dir TEXT NOT NULL, branch TEXT NOT NULL, base_commit TEXT NOT NULL,
  session_id TEXT, merged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS review_workspace_owner ON review_workspaces(owner_type, owner_id);
CREATE TABLE IF NOT EXISTS review_schedule_workspaces (
  workspace_id TEXT PRIMARY KEY REFERENCES review_workspaces(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS review_schedule_workspaces_run ON review_schedule_workspaces(run_id);
CREATE TABLE IF NOT EXISTS review_workspace_prs (
  workspace_id TEXT PRIMARY KEY REFERENCES review_workspaces(id) ON DELETE CASCADE,
  repository TEXT NOT NULL, url TEXT NOT NULL
);`);

const writing = new Set<string>();
const view = (row: Workspace): ReviewWorkspace => ({
  id: row.id, agentId: row.agent_id, directory: row.directory, branch: row.branch,
  sessionId: row.session_id, status: row.merged ? 'merged' : busy(row) ? 'running' : 'ready',
});
const get = (id: string) => db.prepare('SELECT * FROM review_workspaces WHERE id=?').get(id) as Workspace | undefined;
const busy = (row: Workspace) => workspaceRunning(row.directory) ||
  (!!row.session_id && (sessionMoving(row.session_id) || isSessionWorkActive(row.session_id)));

export function managedWorkspace(directory: string) {
  return db.prepare('SELECT * FROM review_workspaces WHERE directory=?').get(directory) as Workspace | undefined;
}

export function rememberWorktree(owner: Owner, ownerId: string, batch: Pick<WorktreeBatch, 'baseDir'>, slot: WorktreeSlot,
  scheduleRun?: string) {
  if (!slot.baseCommit) return;
  db.prepare(`INSERT OR IGNORE INTO review_workspaces (id,owner_type,owner_id,agent_id,directory,base_dir,branch,base_commit)
    VALUES (?,?,?,?,?,?,?,?)`).run(randomUUID(), owner, ownerId, slot.agentId, slot.dir, batch.baseDir, slot.branch, slot.baseCommit);
  if (scheduleRun) db.prepare(`INSERT OR IGNORE INTO review_schedule_workspaces (workspace_id, run_id)
    SELECT id,? FROM review_workspaces WHERE directory=? AND owner_type=? AND owner_id=?`).run(scheduleRun, slot.dir, owner, ownerId);
}

export function forgetCleanedWorktrees(batch: WorktreeBatch, runId: string, keep: Set<string>) {
  const forget = db.prepare(`DELETE FROM review_workspaces WHERE owner_type='group' AND owner_id=?
    AND directory=? AND session_id IS NULL AND id IN
      (SELECT workspace_id FROM review_schedule_workspaces WHERE run_id=?)`);
  for (const [id, slot] of batch.slots) {
    if (!keep.has(id) && !existsSync(slot.dir)) forget.run(batch.sessionId, slot.dir, runId);
  }
}

export async function recoverScheduledWorktrees(sessionId: string, runId: string, baseDir: string, agents: string[]) {
  const rows = db.prepare(`SELECT workspaces.* FROM review_schedule_workspaces AS runs
    JOIN review_workspaces AS workspaces ON workspaces.id=runs.workspace_id
    WHERE runs.run_id=? AND workspaces.owner_type='group' AND workspaces.owner_id=?`).all(runId, sessionId) as Workspace[];
  const slots = new Map<string, WorktreeSlot>();
  for (const row of rows) {
    if (!agents.includes(row.agent_id)) continue;
    if (path.relative(baseDir, row.base_dir) || row.merged || busy(row) || await branchOf(row.directory) !== row.branch) {
      throw new Error(`无法续用 ${row.agent_id} 的原工作树，请在代码审查中检查该分支。`);
    }
    slots.set(row.agent_id, { agentId: row.agent_id, dir: row.directory, branch: row.branch, baseCommit: row.base_commit });
  }
  return slots;
}

export function useReviewWorkspace(directory: string) {
  const row = managedWorkspace(directory);
  if (row && writing.has(row.base_dir)) throw new Error('工作树正在提交或合并，请稍后再执行');
  return occupyWorkspace(directory, row?.session_id ?? row?.owner_id ?? '');
}

export function linkReviewWorkspace(directory: string, sessionId: string, agentId?: string) {
  db.prepare('UPDATE review_workspaces SET session_id=?, agent_id=COALESCE(?,agent_id) WHERE directory=?')
    .run(sessionId, agentId ?? null, directory);
}

export async function reopenReviewWorkspace(directory: string) {
  const row = db.prepare('SELECT id,merged FROM review_workspaces WHERE directory=?').get(directory) as {id: string; merged: number} | undefined;
  if (!row?.merged) return;
  const head = await git(['rev-parse', 'HEAD'], directory);
  if (head.ok) db.prepare('UPDATE review_workspaces SET merged=0,base_commit=? WHERE id=?').run(head.stdout.trim(), row.id);
}

async function discoverLegacyWorktrees(owner: Owner, id: string) {
  const task = owner === 'task' ? getProjectTask(id) : undefined;
  const project = task ? getProject(task.project_id) : undefined;
  const cwd = owner === 'group' ? getSession(id)?.cwd : project?.path;
  if (!cwd || (owner === 'group' && isSessionWorkActive(id))) return;
  const taskRuns = task ? db.prepare('SELECT agent_id,session_id,workspace,status FROM project_task_runs WHERE task_id=? ORDER BY rowid DESC')
    .all(id) as Array<{agent_id: string; session_id: string | null; workspace: string | null; status: string}> : [];
  if (taskRuns.some(row => row.status === 'running')) return;
  const base = await git(['rev-parse', '--show-toplevel'], cwd);
  if (!base.ok) return;
  const baseDir = path.normalize(base.stdout.trim());
  const list = await git(['worktree', 'list', '--porcelain', '-z'], baseDir);
  if (!list.ok) return;
  const root = path.normalize(worktreeRootOf(id));
  for (const entry of list.stdout.split('\0\0')) {
    const lines = entry.split('\0');
    const directory = lines.find(line => line.startsWith('worktree '))?.slice(9);
    const branch = lines.find(line => line.startsWith('branch refs/heads/clab/wt/'))?.slice('branch refs/heads/'.length);
    if (!directory || !branch || path.relative(root, path.dirname(path.normalize(directory)))) continue;
    const legacy = taskRuns.find(row => {
      if (!row.workspace) return false;
      const relative = path.relative(directory, row.workspace);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
    if (task && !legacy) continue;
    const agentId = legacy?.agent_id ?? /^clab\/wt\/(.+)-[a-f0-9]{6}$/.exec(branch)?.[1];
    if (!agentId) continue;
    const baseCommit = await git(['merge-base', 'HEAD', branch], baseDir);
    if (!baseCommit.ok) continue;
    rememberWorktree(owner, id, { baseDir }, { agentId, dir: path.normalize(directory), branch, baseCommit: baseCommit.stdout.trim() });
    if (legacy?.session_id) linkReviewWorkspace(path.normalize(directory), legacy.session_id, agentId);
  }
}

async function commitWorkspace(row: Workspace, subject: string, stageAll: boolean) {
  if (!stageAll) return commitStagedWorkspace(row.directory, subject);
  if (stageAll) {
    const staged = await git(worktreeArgs(['add', '-A']), row.directory);
    if (!staged.ok) throw new Error(staged.stderr.trim() || '无法暂存工作树改动');
  }
  const changed = await git(worktreeArgs(['diff', '--cached', '--name-only']), row.directory);
  if (!changed.ok) throw new Error(changed.stderr.trim() || '无法读取暂存区');
  if (!changed.stdout.trim()) {
    return;
  }
  const result = await git(['commit', '-m', subject], row.directory);
  if (!result.ok) throw new Error(result.stderr.trim() || 'Git 提交失败');
}

async function branchOf(dir: string) {
  const result = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir);
  return result.ok ? result.stdout.trim() : '';
}

async function githubTarget(row: Workspace) {
  const [remote, push, branch] = await Promise.all([
    git(['remote', 'get-url', 'origin'], row.base_dir), git(['remote', 'get-url', '--push', 'origin'], row.directory),
    branchOf(row.base_dir),
  ]);
  const repository = githubRepository(remote.stdout);
  if (!remote.ok || !push.ok || !repository || githubRepository(push.stdout) !== repository || !branch || branch === row.branch) return;
  const existing = db.prepare('SELECT url FROM review_workspace_prs WHERE workspace_id=? AND repository=?')
    .get(row.id, repository) as {url: string} | undefined;
  return { repository, base: branch, url: existing?.url };
}

async function pushWorkspace(row: Workspace) {
  const pushed = await git(['-c', 'credential.interactive=never', 'push', '--set-upstream', 'origin',
    `refs/heads/${row.branch}:refs/heads/${row.branch}`], row.directory);
  if (!pushed.ok) throw new Error(pushed.stderr.trim() || '发布分支失败');
}

async function changesOf(row: Workspace): Promise<WorkspaceChanges> {
  if (await branchOf(row.directory) !== row.branch) throw new Error('工作树分支已切换，请从原分支查看改动');
  const [changes, tracked, index, head, branchHead, stagedPatch, unstagedPatch] = await Promise.all([
    git(worktreeArgs(['diff', '--no-ext-diff', '--no-textconv', row.base_commit]), row.directory),
    git(worktreeArgs(['diff', '--name-only', '-z', row.base_commit]), row.directory),
    readWorkspaceIndex(row.directory),
    git(['rev-parse', 'HEAD'], row.base_dir),
    git(['rev-parse', 'HEAD'], row.directory),
    git(worktreeArgs(['diff', '--no-ext-diff', '--no-textconv', '--cached', '--binary']), row.directory),
    git(worktreeArgs(['diff', '--no-ext-diff', '--no-textconv', '--binary']), row.directory),
  ]);
  if (![changes, tracked, head, branchHead, stagedPatch, unstagedPatch].every(result => result.ok)) {
    throw new Error('无法读取 Git 改动，工作树可能已移除或差异过大');
  }
  const newFiles = index.newFiles;
  const files = [...new Set([...tracked.stdout.split('\0').filter(Boolean), ...index.stagedFiles, ...index.unstagedFiles])];
  const hash = createHash('sha256').update(head.stdout).update(branchHead.stdout).update(changes.stdout)
    .update(stagedPatch.stdout).update(unstagedPatch.stdout).update(files.join('\0'));
  const limit = 180_000;
  let patch = changes.stdout.slice(0, limit);
  let truncated = changes.stdout.length > limit || newFiles.length > 60;
  for (const file of newFiles.slice(0, 60)) {
    const diff = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', file], row.directory);
    if (!diff.stdout && diff.stderr) truncated = true;
    hash.update(diff.stdout);
    truncated ||= patch.length + diff.stdout.length > limit;
    patch += diff.stdout.slice(0, limit - patch.length);
  }
  const github = await githubTarget(row);
  return { files, patch, truncated, revision: hash.digest('hex'), canOpenPullRequest: !!github, github,
    stagedFiles: index.stagedFiles, unstagedFiles: index.unstagedFiles, hasCommits: branchHead.stdout.trim() !== row.base_commit };
}

// 从已提交快照开始。未提交改动留在原目录，创建失败不能回落到共享目录执行。
export async function isolateSession(id: string, expectedCwd: string, baseBranch?: string, expectedHead?: string) {
  const session = getSession(id);
  if (!session?.cwd || !session.agent_id || session.cwd !== expectedCwd || session.kind !== 'direct' || session.archived_at) {
    throw new Error('会话或工作目录已变更，请重新打开会话。');
  }
  if (isSessionWorkActive(id) || session.paused_message_id || gitWriting(session.cwd)) throw new Error('请先结束当前任务或 Git 操作。');
  const release = reserveSessionMove(id);
  try {
    const root = realpathSync(session.cwd);
    if (managedWorkspace(root)) throw new Error('当前会话已在独立工作树中。');
    const top = await git(['rev-parse', '--show-toplevel'], root);
    if (!top.ok || path.relative(root, realpathSync(top.stdout.trim()))) throw new Error('请选择 Git 仓库根目录。');
    if (baseBranch && !(await git(['show-ref', '--verify', '--quiet', 'refs/heads/' + baseBranch], root)).ok) {
      throw new Error('请选择有效的本地基准分支。');
    }
    const base = await git(['rev-parse', '--verify', '--end-of-options', baseBranch ? 'refs/heads/' + baseBranch + '^{commit}' : 'HEAD'], root);
    if (!base.ok) throw new Error('请先在仓库中创建一个提交。');
    if (!baseBranch && expectedHead && expectedHead !== base.stdout.trim()) throw new Error('当前提交已变更，请重新选择基准。');
    const batch = await createWorktrees(root, [session.agent_id], id, undefined, base.stdout.trim());
    const slot = batch.slots.get(session.agent_id);
    if (!slot?.baseCommit) throw new Error(batch.failures[0]?.reason || '创建工作树失败。');
    const current = getSession(id);
    if (current?.cwd !== session.cwd || current.agent_id !== session.agent_id || current.archived_at) {
      throw new Error('会话已变更，原目录未切换。工作树保留在 ' + slot.dir);
    }
    withTransaction(() => {
      rememberWorktree('session', id, batch, slot);
      linkReviewWorkspace(slot.dir, id);
      updateSession(id, { cwd: slot.dir, sdk_session_id: null, sdk_thread_permission: null });
    });
    return { cwd: slot.dir, branch: slot.branch };
  } finally { release(); }
}

export function registerWorktreeReviewRoutes(app: Express) {
  registerPullRequestReview(app, '/api/review-workspaces/:id/pull-requests', async req => {
    const row = get(req.params.id);
    const repository = row && await githubOrigin(row.base_dir);
    if (row && repository) return { repository, directory: row.base_dir };
  });
  app.get('/api/review-workspaces', async (req, res) => {
    const { owner, id } = req.query;
    if ((owner !== 'group' && owner !== 'task' && owner !== 'session') || typeof id !== 'string') return res.status(400).json({ error: '请选择工作空间' });
    if (owner === 'session') {
      const cwd = getSession(id)?.cwd;
      const rows = db.prepare('SELECT * FROM review_workspaces WHERE session_id=? ORDER BY rowid DESC').all(id) as Workspace[];
      return res.json({ workspaces: rows.filter(row => cwd && checkoutKey(cwd) === checkoutKey(row.directory)).map(view) });
    }
    const getRows = () => db.prepare('SELECT * FROM review_workspaces WHERE owner_type=? AND owner_id=? ORDER BY rowid DESC').all(owner, id) as Workspace[];
    let rows = getRows();
    if (!rows.length) {
      await discoverLegacyWorktrees(owner, id);
      rows = getRows();
    }
    if (owner === 'group' && req.query.changes === '1') {
      const visible = await Promise.all(rows.map(async row => {
        if (row.merged || busy(row)) return true;
        const [head, status] = await Promise.all([
          git(['rev-parse', 'HEAD'], row.directory),
          git(worktreeArgs(['status', '--porcelain', '-z']), row.directory),
        ]);
        return head.ok && status.ok && (head.stdout.trim() !== row.base_commit || !!status.stdout);
      }));
      rows = rows.filter((_row, i) => visible[i]);
    }
    res.json({ workspaces: rows.map(view) });
  });
  app.get('/api/review-workspaces/:id', async (req, res) => {
    const row = get(req.params.id);
    if (!row) return res.status(404).json({ error: '工作树不存在' });
    try {
      res.json({ ...view(row), ...await changesOf(row) });
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
    }
  });
  app.get('/api/review-workspaces/:id/file', async (req, res) => {
    const row = get(req.params.id);
    const filename = req.query.path;
    if (!row) return res.sendStatus(404);
    if (typeof filename !== 'string' || !filename) return res.status(400).json({ error: '请选择改动文件' });
    try {
      if (await branchOf(row.directory) !== row.branch) throw new Error('工作树分支已切换');
      res.json(await readWorkspaceFile(row.directory, filename));
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
    }
  });
  app.post('/api/review-workspaces/:id/continue', async (req, res) => {
    const row = get(req.params.id);
    if (!row || row.merged) return res.status(404).json({ error: '工作树不可继续' });
    if (busy(row) || writing.has(row.base_dir)) return res.status(409).json({ error: '工作树仍在使用' });
    if (await branchOf(row.directory) !== row.branch) return res.status(409).json({ error: '工作树分支已切换或移除' });
    if (busy(row) || writing.has(row.base_dir)) return res.status(409).json({ error: '工作树仍在使用' });
    const previous = get(row.id)?.session_id;
    const target = previous && getSession(previous);
    if (target) {
      if (!target.cwd || target.archived_at || checkoutKey(target.cwd) !== checkoutKey(row.directory)) {
        return res.status(409).json({ error: '原会话已归档或已切换工作目录，请先恢复原工作树。' });
      }
      return res.json({ sessionId: previous });
    }
    const id = randomUUID();
    const at = new Date().toISOString();
    const source = row.owner_type === 'group' ? getSession(row.owner_id) : undefined;
    createSession({ id, title: `继续工作树（${row.agent_id}）`, kind: 'direct', model: '', agent_id: row.agent_id,
      sdk_session_id: null, cwd: row.directory, permission_mode: source?.permission_mode ?? 'default',
      agent_ids: null, orchestration: null, reasoning_effort: null, scenario_id: null, system_prompt: null,
      created_at: at, updated_at: at });
    if (source) updateSession(id, { handoff_context: historySummary(getMessagesBySession(source.id)) });
    linkReviewWorkspace(row.directory, id);
    res.status(201).json({ sessionId: id });
  });
  app.post('/api/review-workspaces/:id/:action', async (req, res) => {
    const row = get(req.params.id);
    const action = req.params.action;
    if (!row || row.merged) return res.status(404).json({ error: '工作树不可操作' });
    if (!['commit', 'merge', 'publish', 'pr', 'stage', 'unstage'].includes(action)) return res.sendStatus(404);
    if (busy(row) || writing.has(row.base_dir)) return res.status(409).json({ error: '工作树或主仓库正在使用' });
    writing.add(row.base_dir);
    let release: (() => void) | undefined;
    try {
      release = action === 'merge' ? reserveGitWrite(row.directory, row.base_dir) : reserveGitWrite(row.directory);
      if (action === 'stage' || action === 'unstage') {
        const { path: filename, revision, hunkId } = req.body ?? {};
        if (typeof filename !== 'string' || !filename || typeof revision !== 'string' ||
          (hunkId !== undefined && (typeof hunkId !== 'string' || !/^[a-f0-9]{64}$/.test(hunkId)))) {
          return res.status(400).json({ error: '请选择文件或变更块' });
        }
        if (await branchOf(row.directory) !== row.branch) throw new Error('工作树分支已切换');
        await changeWorkspaceIndex(row.directory, filename, revision, action === 'unstage', hunkId);
        return res.json({ ok: true });
      }
      const changes = await changesOf(row);
      if (req.body?.revision !== changes.revision) throw new Error('改动或主分支已更新，请重新查看差异');
      const existingCommits = action === 'pr' || req.body?.commitMode === 'existing';
      if (existingCommits ? !changes.hasCommits : !changes.files.length) throw new Error(existingCommits ? '请先提交要发布的改动' : '当前没有可以提交的改动');
      const target = action === 'publish' || action === 'pr' ? changes.github : undefined;
      if ((action === 'publish' || action === 'pr') && !target) throw new Error('当前仓库没有可用的 GitHub origin');
      if (action === 'pr' && target) {
        const input = readPullRequestInput(req.body?.pullRequest);
        if (input.base === row.branch || !(await git(['check-ref-format', 'refs/heads/' + input.base], row.directory)).ok) {
          throw new Error('请选择有效的目标分支');
        }
        const url = await createWorkspacePullRequest(target.repository, row.branch, row.directory, input, () => pushWorkspace(row));
        db.prepare('INSERT OR REPLACE INTO review_workspace_prs (workspace_id,repository,url) VALUES (?,?,?)')
          .run(row.id, target.repository, url);
        return res.json({ ok: true, pullRequestUrl: url });
      }
      if (action === 'merge') {
        const status = await git(['status', '--porcelain'], row.base_dir);
        const branch = await branchOf(row.base_dir);
        if (!status.ok || status.stdout.trim() || !branch || branch === row.branch) throw new Error('请先处理主工作区现有改动并切换到目标分支');
      }
      if (!existingCommits) {
        const stagedOnly = action === 'commit' && req.body?.commitMode === 'staged';
        const subject = stagedOnly ? (typeof req.body?.message === 'string' ? req.body.message.trim() : '') : `Clab: review ${row.agent_id} workspace`;
        if (typeof subject !== 'string' || !subject || subject.length > 256 || /[\r\n\0]/.test(subject)) throw new Error('请输入 1 至 256 字的单行提交信息');
        await commitWorkspace(row, subject, !stagedOnly);
      }
      if (action === 'merge') {
        const merged = await git(['merge', '--no-ff', '--no-edit', row.branch], row.base_dir);
        if (!merged.ok) {
          const conflict = await git(['diff', '--name-only', '--diff-filter=U'], row.base_dir);
          if (conflict.ok && conflict.stdout.trim()) {
            const aborted = await git(['merge', '--abort'], row.base_dir);
            if (!aborted.ok) throw new Error('主工作区合并中止失败，请检查 Git 状态');
            throw new Error('合并冲突。可打开此工作树继续处理：' + conflict.stdout.trim());
          }
          throw new Error(merged.stderr.trim() || '合并失败');
        }
        const remaining = await readWorkspaceIndex(row.directory);
        if (remaining.stagedFiles.length || remaining.unstagedFiles.length) {
          const mergedHead = await git(['rev-parse', 'HEAD'], row.directory);
          if (mergedHead.ok) db.prepare('UPDATE review_workspaces SET base_commit=? WHERE id=?').run(mergedHead.stdout.trim(), row.id);
        } else {
          db.prepare('UPDATE review_workspaces SET merged=1 WHERE id=?').run(row.id);
        }
      }
      if (action === 'publish' && target) {
        await pushWorkspace(row);
        return res.json({ ok: true, pullRequestUrl: `https://github.com/${target.repository}/compare/${encodeURIComponent(target.base)}...${encodeURIComponent(row.branch)}?expand=1` });
      }
      res.json({ ok: true, status: get(row.id)?.merged ? 'merged' : 'ready' });
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
    } finally {
      release?.();
      writing.delete(row.base_dir);
    }
  });
}
