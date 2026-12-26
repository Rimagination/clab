import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Response } from 'express';
import type { GitWorkspaceOverview } from '../shared/worktree-review.js';
import { getSession } from './db.js';
import { isSessionWorkActive } from './run-hub.js';
import { changeWorkspaceIndex, commitStagedWorkspace, readWorkspaceFile, readWorkspaceIndex, reviewDigest } from './worktree-index.js';
import { githubOrigin, registerPullRequestReview } from './worktree-pull-request.js';
import { git } from './worktree.js';
import { gitWriting, reserveGitWrite, sessionMoving, workspaceRunning } from './workspace-activity.js';
import { registerWorkspaceTextEditor } from './workspace-files.js';
import { managedWorkspace } from './worktree-review.js';

async function overview(directory: string): Promise<GitWorkspaceOverview> {
  const [branch, head, branches, commits, index, patch, github] = await Promise.all([
    git(['symbolic-ref', '--quiet', '--short', 'HEAD'], directory), git(['rev-parse', '--verify', 'HEAD'], directory),
    git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], directory),
    git(['log', '-20', '--format=%H%x00%s'], directory),
    readWorkspaceIndex(directory),
    git(['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv'], directory),
    githubOrigin(directory),
  ]);
  if (!patch.ok || !branches.ok) throw new Error('无法读取当前 Git 状态。');
  return {
    branch: branch.stdout.trim(), head: head.ok ? head.stdout.trim() : '',
    branches: branches.stdout.split(/\r?\n/).filter(Boolean),
    commits: commits.ok ? commits.stdout.trimEnd().split(/\r?\n/).filter(Boolean).map(line => {
      const [sha, subject] = line.split('\0');
      return { sha, subject };
    }) : [],
    stagedFiles: index.stagedFiles, unstagedFiles: index.unstagedFiles, conflicted: index.conflicted, github,
    revision: reviewDigest(branch.stdout, head.stdout, patch.stdout),
  };
}

export function registerWorkspaceGit(
  app: Express, base: string, rootOf: (res: Response) => string, sessionOf: (res: Response) => string,
) {
  app.use(base, async (req, res, next) => {
    if (req.path === '/') return next();
    const root = rootOf(res);
    const gitRoot = await git(['rev-parse', '--show-toplevel'], root);
    if (!gitRoot.ok) return res.status(400).json({ error: '此工作区没有 Git 仓库。' });
    try {
      if (path.relative(root, fs.realpathSync(gitRoot.stdout.trim()))) {
        return res.status(403).json({ error: '完整的 Git 操作需要在原主机授权仓库根目录。' });
      }
      next();
    } catch { res.status(409).json({ error: '仓库目录已移动或删除。' }); }
  }, express.json({ limit: '64kb' }));

  registerPullRequestReview(app, base + '/pull-requests', async (_req, res) => {
    const directory = rootOf(res);
    const repository = await githubOrigin(directory);
    return repository ? { repository, directory } : undefined;
  });
  app.get(base + '/status', async (_req, res) => {
    try {
      const root = rootOf(res);
      res.json({ ...await overview(root), inUse: workspaceRunning(root), managed: !!managedWorkspace(root) });
    }
    catch (error) { res.status(409).json({ error: (error as Error).message }); }
  });
  app.get(base + '/file', async (req, res) => {
    if (typeof req.query.path !== 'string' || !req.query.path) return res.sendStatus(400);
    try { res.json(await readWorkspaceFile(rootOf(res), req.query.path)); }
    catch (error) { res.status(409).json({ error: (error as Error).message }); }
  });
  app.get(base + '/commits/:sha', async (req, res) => {
    const { sha } = req.params;
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return res.sendStatus(400);
    const log = await git(['log', '-20', '--format=%H'], rootOf(res));
    if (!log.ok || !log.stdout.split(/\s+/).includes(sha)) return res.sendStatus(404);
    const diff = await git(['show', '--format=', '--no-ext-diff', '--no-textconv', '--no-color', sha, '--'], rootOf(res));
    if (!diff.ok) return res.status(409).json({ error: '无法读取此提交的改动。' });
    res.json({ patch: diff.stdout.slice(0, 180_000), truncated: diff.stdout.length > 180_000 });
  });
  app.post(base + '/:action', async (req, res) => {
    const { action } = req.params;
    if (!['stage', 'unstage', 'commit', 'switch'].includes(action)) return res.sendStatus(404);
    const root = rootOf(res);
    if (isSessionWorkActive(sessionOf(res)) || sessionMoving(sessionOf(res))) {
      return res.status(409).json({ error: '工作区正在执行任务，请等当前操作结束后重试。' });
    }
    let release: (() => void) | undefined;
    try {
      release = reserveGitWrite(root);
      const { path: filename, revision, hunkId, message, branch } = req.body ?? {};
      if (typeof revision !== 'string') throw new Error('请刷新 Git 状态后再试。');
      if (action === 'stage' || action === 'unstage') {
        if (typeof filename !== 'string' || !filename || (hunkId !== undefined && !/^[a-f0-9]{64}$/.test(hunkId))) {
          throw new Error('请选择文件或变更块。');
        }
        await changeWorkspaceIndex(root, filename, revision, action === 'unstage', hunkId);
      } else {
        const current = await overview(root);
        if (current.revision !== revision) throw new Error('分支或暂存内容已更新，请刷新后重试。');
        if (action === 'commit') await commitStagedWorkspace(root, message);
        else {
          if (managedWorkspace(root)) throw new Error('独立工作树已绑定任务分支，请在原目录切换分支。');
          if (typeof branch !== 'string' || branch.startsWith('-') || !current.branches.includes(branch)) throw new Error('请选择有效的本地分支。');
          const status = await git(['status', '--porcelain', '-z'], root);
          if (!status.ok || status.stdout) throw new Error('请先处理当前工作区的改动，再切换分支。');
          const result = await git(['switch', '--no-guess', branch], root);
          if (!result.ok) throw new Error(result.stderr.trim() || '无法切换分支。');
        }
      }
      res.json({ ok: true });
    } catch (error) { res.status(409).json({ error: (error as Error).message }); }
    finally { release?.(); }
  });
}

export function registerLocalWorkspaceGit(app: Express) {
  const file = '/api/sessions/:sessionId/workspace-file';
  app.use(file, (req, res, next) => {
    const session = getSession(req.params.sessionId);
    if (!session?.cwd || session.kind === 'group' || session.cwd !== req.query.cwd) {
      return res.status(409).json({ error: '工作目录已变更，请重新打开文件。' });
    }
    if (req.method === 'PUT' && (gitWriting(session.cwd) || sessionMoving(session.id))) {
      return res.status(409).json({ error: '工作区正在执行 Git 操作，请稍后再保存。' });
    }
    res.locals.editorRoot = session.cwd;
    next();
  });
  registerWorkspaceTextEditor(app, file, res => res.locals.editorRoot);
  const base = '/api/sessions/:sessionId/workspace-git';
  app.use(base, (req, res, next) => {
    const session = getSession(req.params.sessionId);
    try {
      if (!session?.cwd || !path.isAbsolute(session.cwd)) throw new Error();
      res.locals.gitWorkspace = { root: fs.realpathSync(session.cwd), sessionId: session.id };
    } catch { return res.status(404).json({ error: '此会话没有有效的工作目录。' }); }
    next();
  });
  registerWorkspaceGit(app, base, res => res.locals.gitWorkspace.root, res => res.locals.gitWorkspace.sessionId);
}
