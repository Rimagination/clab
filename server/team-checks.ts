import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { declaredFile } from './team-plan.js';
import { git, teamWorkspaceIssue, type WorktreeBatch, type WorktreeSlot } from './worktree.js';

export interface TeamCheckScope {
  head?: string;
  tests: number;
}

interface Repository {
  head?: string;
  tests: string[];
  files: string[];
  blocked?: string;
}

const testFile = (file: string) => /(?:^|\/)(?:test|.+[.-]test|test-.+)\.[cm]?js$/.test(file) ||
  /(?:^|\/)test\/.+\.[cm]?js$/.test(file);

export async function inspectTeamRepository(cwd: string): Promise<Repository> {
  const stop = (blocked: string) => ({ blocked, files: [], tests: [] });
  const root = await git(['rev-parse', '--show-prefix'], cwd);
  if (!root.ok || root.stdout.trim()) return stop('写入任务需要使用 Git 仓库根目录。请在群设置中选择仓库，或改为只读。');
  const head = await git(['rev-parse', '--verify', 'HEAD'], cwd);
  if (!head.ok) return stop('没有可用于创建独立工作树的提交。请先提交项目的初始版本。');
  const status = await git(['status', '--porcelain=v1', '-z'], cwd);
  if (!status.ok) return stop('无法核对仓库状态，已暂停分工。');
  if (status.stdout) {
    const files = status.stdout.split('\0').filter(Boolean);
    const conflict = files.some(file => /^(DD|AU|UD|UA|DU|AA|UU) /.test(file));
    return stop((conflict ? '主工作区有未解决的冲突，' : '主工作区有未提交的改动，') +
      '请先处理后再开始。' + files[0].slice(3, 100).replace(/[\r\n\t]/g, ' '));
  }
  const tree = await git(['ls-tree', '-r', '--name-only', '-z', head.stdout.trim()], cwd);
  if (!tree.ok) return stop('无法核对项目的测试文件，已暂停分工。');
  const files = tree.stdout.split('\0').filter(Boolean);
  return { head: head.stdout.trim(), files, tests: files.filter(testFile) };
}

// Only the built-in Node runner, only the original test set. No shell, package
// hooks, inherited credentials, or dependency links from member worktrees.
function runTests(cwd: string, files: string[], signal: AbortSignal) {
  return new Promise<{ ok: boolean; report: string }>(resolve => {
    const start = Date.now();
    const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
    const args = [permission, '--allow-fs-read=' + cwd, '--test', '--experimental-test-isolation=none',
      '--test-reporter=tap', '--', ...files.map(file => './' + file)];
    execFile(process.execPath, args, {
      cwd, encoding: 'utf8', signal, timeout: 60_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
      env: { ELECTRON_RUN_AS_NODE: '1', ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }) },
    }, (err, stdout) => {
      // Never copy arbitrary project output into chat. A zero exit without
      // positive, complete TAP counts (including skipped tests) is insufficient.
      const summary = /# tests (\d+)\r?\n# suites \d+\r?\n# pass (\d+)\r?\n# fail (\d+)\r?\n# cancelled (\d+)\r?\n# skipped (\d+)\r?\n# todo (\d+)\r?\n# duration_ms [\d.]+\s*$/.exec(stdout);
      const [total, pass, fail, cancelled, skipped, todo] = summary?.slice(1).map(Number) ?? [];
      const ok = !err && total > 0 && pass === total && fail + cancelled + skipped + todo === 0;
      const result = summary ? '通过 ' + pass + '/' + total + '，失败 ' + fail + '，取消 ' + cancelled +
        '，跳过 ' + skipped + '，待办 ' + todo : '未取得完整测试统计';
      const exit = !err ? '0' : signal.aborted ? '已停止' : err.killed ? '超时或被终止' : String(err.code ?? '未知');
      resolve({ ok, report: 'node --test（原有 ' + files.length + ' 个测试文件），' + result +
        '。退出状态 ' + exit + '，耗时 ' + (Date.now() - start) + ' ms。' });
    });
  });
}

// Build one combined snapshot for independent regression tests. Do not merge
// or stage anything in the user's checkout or in a member's index.
async function candidate(batch: WorktreeBatch, repo: Repository, changes: Map<string, WorktreeSlot | null>,
  cwd: string, signal: AbortSignal) {
  const sources = new Map(repo.files.map(file => [file, batch.baseDir]));
  for (const [file, slot] of changes) {
    if (slot) sources.set(file, slot.dir);
    else sources.delete(file);
  }
  if (sources.size > 10_000) throw Error('文件数量超出自动验收范围。');
  const roots = new Map<string, string>();
  const digest = createHash('sha256');
  let size = 0;
  for (const [file, source] of sources) {
    signal.throwIfAborted();
    if (!file || file.includes('\\') || file.includes(':') || file.split('/').some(part =>
      !part || part === '.' || part === '..' || /^(?:\.git|\.env(?:\..*)?|node_modules)$/i.test(part)))
      throw Error('项目含不支持复制的路径。');
    if (!roots.has(source)) roots.set(source, await realpath(source));
    const path = resolve(roots.get(source)!, file);
    const stat = await lstat(path);
    if (!stat.isFile() || await realpath(path) !== path) throw Error('项目包含链接或非普通文件。');
    if ((size += stat.size) > 128 * 1024 ** 2) throw Error('文件总量超出自动验收范围。');
    const data = await readFile(path);
    const target = join(cwd, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data, { flag: 'wx' });
    digest.update(JSON.stringify([file, data.length])).update(data);
  }
  return digest.digest('hex').slice(0, 12);
}

export async function checkTeamDelivery(batch: WorktreeBatch, scope: TeamCheckScope,
  display: (id: string) => string, signal: AbortSignal, writes: string[]) {
  const changes = new Map<string, WorktreeSlot | null>();
  const issue = await teamWorkspaceIssue(batch, display, (file, slot) => changes.set(file, slot));
  if (issue) return { status: 'failed', report: issue + '未执行测试。' } as const;
  const repo = await inspectTeamRepository(batch.baseDir);
  if (repo.blocked || !scope.head || repo.head !== scope.head || repo.tests.length !== scope.tests ||
      [...batch.slots.values()].some(slot => slot.baseCommit !== scope.head))
    return { status: 'failed', report: '仓库状态或测试基准已变化，未执行测试。' } as const;
  const prefix = '基准 ' + scope.head.slice(0, 10) + '，共改动 ' + changes.size + ' 个文件。';
  if (repo.tests.some(file => changes.has(file)))
    return { status: 'failed', report: prefix + '原有测试文件被改动，请先核对。未执行测试。' } as const;
  const extra = [...changes.keys()].find(file => !declaredFile(file, writes));
  if (extra) return { status: 'pending', report: prefix + '发现计划外改动 ' +
    extra.replace(/[\r\n\t]/g, ' ').slice(0, 140) + '，请人工核对。未执行测试。' } as const;
  if (!repo.tests.length)
    return { status: 'pending', report: prefix + '没有可运行的原有 Node 测试，请人工复核。' } as const;
  const cwd = await mkdtemp(join(tmpdir(), 'clab-team-check-'));
  try {
    const snapshot = await candidate(batch, repo, changes, cwd, signal);
    const result = await runTests(cwd, repo.tests, signal);
    return { status: result.ok ? 'done' : 'failed', report: prefix + '合并快照 ' + snapshot + '。' + result.report } as const;
  } catch {
    return { status: 'failed', report: prefix + '无法完成只读快照测试，请核对文件、链接和项目大小。' } as const;
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 });
  }
}
