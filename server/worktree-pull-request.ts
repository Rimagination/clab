import { execFile } from 'node:child_process';
import type { Express, Request, Response } from 'express';
import { failedPullRequestCheck, type PullRequestFeedback, type PullRequestFile, type PullRequestMergeMethod, type PullRequestReview, type PullRequestReviewEvent, type PullRequestSummary } from '../shared/worktree-review.js';
import { git } from './worktree.js';

export function githubRepository(remote: string) {
  const repository = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/
    .exec(remote.trim())?.[1];
  return repository?.split('/').some(part => part === '.' || part === '..') ? undefined : repository;
}

export async function githubOrigin(directory: string) {
  const remote = await git(['remote', 'get-url', 'origin'], directory);
  return remote.ok ? githubRepository(remote.stdout) : undefined;
}

export interface PullRequestInput {
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export function readPullRequestInput(value: unknown): PullRequestInput {
  const input = value as Partial<PullRequestInput> | undefined;
  const base = typeof input?.base === 'string' ? input.base.trim() : '';
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  const body = typeof input?.body === 'string' ? input.body : '';
  if (!base || base.length > 255 || base.startsWith('-') || /[\x00-\x20\x7f]/.test(base)) throw new Error('请选择有效的目标分支');
  if (!title || title.length > 256 || /[\r\n\0]/.test(title)) throw new Error('请输入 1 至 256 字的单行 PR 标题');
  if (body.length > 65_536 || body.includes('\0')) throw new Error('PR 说明过长或包含无效字符');
  return { base, title, body, draft: input?.draft === true };
}

function runGh(args: string[], cwd: string, input?: string) {
  return new Promise<string>((resolve, reject) => {
    const processHandle = execFile('gh', args, { cwd, timeout: 45_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (!error) return resolve(String(stdout).trim());
      if (error.code === 'ENOENT') return reject(new Error('需要安装 GitHub CLI 并运行 gh auth login'));
      if (error.killed) return reject(new Error('GitHub CLI 请求超时，请重试。'));
      reject(new Error(String(stderr || 'GitHub CLI 执行失败').trim().slice(0, 1800)));
    });
    if (input !== undefined) {
      processHandle.stdin?.on('error', () => {});
      processHandle.stdin?.end(input, 'utf8');
    }
  });
}

async function gh(args: string[], cwd: string, input?: string) {
  try { return await runGh(args, cwd, input); }
  catch (error) {
    const reading = !input && (args[0] === 'api' && args[1] !== '--method' ||
      args[0] === 'pr' && ['view', 'list'].includes(args[1]));
    if (!reading || !/超时|dial tcp|connection reset|TLS handshake timeout|temporary failure|unexpected EOF/i.test((error as Error).message)) throw error;
    return runGh(args, cwd);
  }
}

const summaryFields = 'number,title,headRefName,isDraft';
const detailFields = summaryFields + ',body,headRefOid,baseRefName,state,reviewDecision,mergeStateStatus,isCrossRepository,changedFiles,statusCheckRollup,latestReviews';
const shaPattern = /^[a-f0-9]{40}$/;
export type PullRequestTarget = { repository: string; directory: string };

export async function readPullRequest(repo: PullRequestTarget, number: string, run = gh): Promise<PullRequestReview> {
  return JSON.parse(await run(['pr', 'view', number, '--repo', repo.repository, '--json', detailFields], repo.directory));
}

export async function readPullRequestComments(repo: PullRequestTarget, number: string, run = gh) {
  const comments = (type: 'issues' | 'pulls') => run(['api',
    `repos/${repo.repository}/${type}/${number}/comments?per_page=50&sort=created&direction=desc`], repo.directory)
    .then(raw => JSON.parse(raw));
  return Promise.all([comments('issues'), comments('pulls')]);
}

export function registerPullRequestReview(
  app: Express, base: string,
  target: (req: Request, res: Response) => Promise<PullRequestTarget | undefined>,
  runCommand = gh,
) {
  const load = async (repo: PullRequestTarget, args: string[], input?: string) =>
    JSON.parse(await runCommand(args, repo.directory, input));
  const list = (repo: PullRequestTarget) => load(repo, ['pr', 'list', '--repo', repo.repository,
    '--state', 'open', '--limit', '30', '--json', summaryFields]) as Promise<PullRequestSummary[]>;
  const endpoint = (repo: PullRequestTarget, number: string) => `repos/${repo.repository}/pulls/${number}`;
  const readHead = (repo: PullRequestTarget, number: string) =>
    runCommand(['api', endpoint(repo, number), '--jq', '.head.sha'], repo.directory);
  const detail = (repo: PullRequestTarget, number: string) => readPullRequest(repo, number, runCommand);
  const guarded = (work: (repo: PullRequestTarget, req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      const repo = await target(req, res);
      if (!repo) return res.status(404).json({ error: '此工作区没有 GitHub origin' });
      if (req.params.number && !/^[1-9]\d{0,9}$/.test(req.params.number)) return res.status(400).json({ error: 'PR 编号无效' });
      res.json(await work(repo, req));
    } catch (error) { res.status(409).json({ error: (error as Error).message }); }
  };
  const sameHead = async (repo: PullRequestTarget, req: Request, expected: unknown) => {
    if (typeof expected !== 'string' || !shaPattern.test(expected) || await readHead(repo, req.params.number) !== expected) {
      throw new Error('PR 已有新的提交，请刷新后重新审查。');
    }
  };
  const sameRepository = (repo: PullRequestTarget, expected: unknown) => {
    if (typeof expected !== 'string' || expected.toLowerCase() !== repo.repository.toLowerCase()) {
      throw new Error('GitHub 仓库已变更，请刷新后重新审查。');
    }
  };
  app.get(base, guarded(list));
  app.get(base + '/:number', guarded(async (repo, req) => {
    const review = await detail(repo, req.params.number);
    return { ...review, body: review.body?.slice(0, 20_000),
      latestReviews: (review.latestReviews ?? []).slice(0, 30).map(entry => ({ ...entry, body: entry.body?.slice(0, 5000) })) };
  }));
  app.get(base + '/:number/files', guarded(async (repo, req) => {
    const page = typeof req.query.page === 'string' && /^[1-9]\d?$/.test(req.query.page) ? Number(req.query.page) : 1;
    const expected = req.query.head;
    await sameHead(repo, req, expected);
    const files = await load(repo, ['api', endpoint(repo, req.params.number) + `/files?per_page=32&page=${page}`]) as PullRequestFile[];
    await sameHead(repo, req, expected);
    return files.map(({ filename, status, additions, deletions, patch }) => ({
      filename, status, additions, deletions, patch: patch?.slice(0, 140_000),
    }));
  }));
  app.get(base + '/:number/feedback', guarded(async (repo, req) => {
    const number = req.params.number;
    await sameHead(repo, req, req.query.head);
    const review = await detail(repo, number);
    if (review.headRefOid !== req.query.head) throw new Error('PR 已有新的提交，请刷新后重试。');
    const prefix = `repos/${repo.repository}`;
    const [[conversation, lines], reviews, checkRuns] = await Promise.all([
      readPullRequestComments(repo, number, runCommand),
      load(repo, ['api', `${endpoint(repo, number)}/reviews?per_page=100`]),
      load(repo, ['api', `${prefix}/commits/${review.headRefOid}/check-runs?per_page=50`]).catch(() => undefined),
    ]);
    await sameHead(repo, req, review.headRefOid);
    type Comment = { body?: string; user?: { login: string }; path?: string; line?: number; position?: number | null; state?: string };
    const comments = (entries: Comment[]) => entries.filter(entry => entry.body?.trim()).map(entry => ({
      author: entry.user?.login || 'GitHub', body: entry.body!.trim().slice(0, 900), path: entry.path,
      line: Number.isInteger(entry.line) ? entry.line : undefined,
    }));
    const feedback: PullRequestFeedback = {
      statusCheckRollup: review.statusCheckRollup ?? [],
      comments: [...comments((lines as Comment[]).filter(entry => entry.position !== null)),
        ...comments((reviews as Comment[]).filter(entry => entry.state !== 'PENDING').reverse()),
        ...comments(conversation)].slice(0, 24),
      checks: (review.statusCheckRollup ?? []).filter(failedPullRequestCheck).slice(0, 20).map(check => {
        const name = check.name || check.context || 'CI';
        const link = check.detailsUrl || check.targetUrl;
        const output = checkRuns?.check_runs?.find((run: { name: string; details_url: string }) =>
          run.name === name && (!check.detailsUrl || run.details_url === check.detailsUrl))?.output;
        return { name, outcome: check.conclusion || check.state || '',
          details: [output?.title, output?.summary].filter(Boolean).join('\n').slice(0, 1200),
          url: typeof link === 'string' && /^https:\/\//i.test(link) ? link.slice(0, 1200) : undefined };
      }),
    };
    return feedback;
  }));
  app.post(base + '/:number/review', guarded(async (repo, req) => {
    const { head, event, body, repository } = req.body ?? {};
    sameRepository(repo, repository);
    if (!(['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] as PullRequestReviewEvent[]).includes(event) ||
      typeof body !== 'string' || body.length > 20_000 || (event !== 'APPROVE' && !body.trim())) {
      throw new Error('请选择有效的审查结论并填写说明。');
    }
    await sameHead(repo, req, head);
    await load(repo, ['api', '--method', 'POST', endpoint(repo, req.params.number) + '/reviews', '--input', '-'],
      JSON.stringify({ commit_id: head, event, body: body.trim() }));
    return { ok: true };
  }));
  app.post(base + '/:number/merge', guarded(async (repo, req) => {
    const { repository, head, method } = req.body ?? {};
    sameRepository(repo, repository);
    if (!(['merge', 'squash', 'rebase'] as PullRequestMergeMethod[]).includes(method)) throw new Error('请选择合并方式。');
    await sameHead(repo, req, head);
    const review = await detail(repo, req.params.number);
    if (review.headRefOid !== head) throw new Error('PR 已有新的提交，请刷新后重试。');
    if (review.state !== 'OPEN' || review.isDraft) throw new Error('只有已就绪的开放 PR 可以合并。');
    if (review.reviewDecision === 'CHANGES_REQUESTED' || review.reviewDecision === 'REVIEW_REQUIRED' ||
      ['BLOCKED', 'DIRTY', 'BEHIND', 'DRAFT'].includes(review.mergeStateStatus ?? '') ||
      (review.statusCheckRollup ?? []).some(check => failedPullRequestCheck(check) ||
        ['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED', 'EXPECTED'].includes(check.status || check.state || ''))) {
      throw new Error('PR 仍有待处理的审查、检查或分支规则，请刷新状态。');
    }
    const merged = await load(repo, ['api', '--method', 'PUT', endpoint(repo, req.params.number) + '/merge', '--input', '-'],
      JSON.stringify({ sha: head, merge_method: method }));
    if (merged.merged !== true) throw new Error(String(merged.message || 'GitHub 尚未完成合并。').slice(0, 500));
    return { merged: true, sha: merged.sha };
  }));
}

function pullRequestUrl(candidate: unknown, repository: string) {
  if (typeof candidate !== 'string') return;
  const parts = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(candidate.trim());
  if (parts?.[1].toLowerCase() === repository.toLowerCase()) return candidate.trim();
}

export async function createWorkspacePullRequest(
  repository: string, head: string, cwd: string, input: PullRequestInput, push: () => Promise<void>,
  runCommand = gh,
) {
  const existing = async () => {
    const raw = await runCommand(['pr', 'list', '--repo', repository, '--head', head, '--base', input.base,
      '--state', 'open', '--limit', '1', '--json', 'url'], cwd);
    return pullRequestUrl(JSON.parse(raw)[0]?.url, repository);
  };
  const known = await existing();
  if (!known) await runCommand(['api', `repos/${repository}/branches/${encodeURIComponent(input.base)}`, '--jq', '.name'], cwd);
  await push();
  if (known) return known;
  try {
    const raw = await runCommand(['pr', 'create', '--repo', repository, '--head', head, '--base', input.base,
      '--title', input.title, '--body-file', '-', ...(input.draft ? ['--draft'] : [])], cwd, input.body);
    const url = raw.split(/\r?\n/).map(line => pullRequestUrl(line, repository)).find(Boolean);
    if (url) return url;
    const created = await existing();
    if (created) return created;
    throw new Error('GitHub 未返回可验证的 PR 链接');
  } catch (error) {
    const recovered = await existing().catch(() => undefined);
    if (recovered) return recovered;
    throw new Error('分支已推送。' + (error as Error).message);
  }
}
