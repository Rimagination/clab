import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { redactForStorage } from './kb/redact.js';
import { git, worktreeRootOf } from './worktree.js';
import { reserveGitWrite } from './workspace-activity.js';

const MAX_FILES = 128;
const MAX_FILE = 2 * 1024 * 1024;
export const MAX_TRANSFER = 12 * 1024 * 1024;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
type Change = { mode: string; text: string; binary?: true } | null;
type FileDelta = { path: string; staged?: Change; working?: Change; untracked?: true; added?: true };
export type WorkspaceDelta = { head: string; files: FileDelta[]; omitted: number; skipped: string[] };

export function hasOnlyFields(value: unknown, names: string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => names.includes(key));
}

// If a credential cannot be safely removed, leave the entire message/file behind.
export function safeTransferText(input: string) {
  if (/[\w.-]{4097}/.test(input)) return { text: '', redactedCount: 1 };
  const result = redactForStorage(input);
  if (/-----BEGIN [^\n]*PRIVATE KEY|^PuTTY-User-Key-File-/im.test(result.text)) {
    return { text: '', redactedCount: result.redactedCount + 1 };
  }
  // Quoted JSON keys, camelCase credentials, short passwords and SDK handles
  // aren't always environment assignments covered by the storage redactor.
  result.text = result.text.replace(/\b[\w.-]{0,60}(?:api[_-]?key|access[_-]?key|private[_-]?key|password|passwd|secret|token|authorization|credentials?|sdk[_-]?session[_-]?id)\b["']?[ \t]*[:=][ \t]*(?:"[^"\n]+"|'[^'\n]+'|[^\s,;)}"']+)/gi, () => {
    result.redactedCount++;
    return '';
  });
  return result;
}

function portable(name: string) {
  return typeof name === 'string' && name.length <= 512 && !/[\\:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069\ufffd]/.test(name)
    && !safeTransferText(name).redactedCount
    && name.split('/').every(part => part && !part.startsWith('.') && !/[ .]$|~\d/.test(part)
      && !/^(con|aux|prn|nul|com\d|lpt\d)(\.|$)/i.test(part)
      && !/^(node_modules|dist|build|vendor|__pycache__|sdk|venv|private|id_(rsa|dsa|ed25519|ecdsa).*|ssh|gnupg|secrets?|credentials?|keychain|worktrees|chat-attachments|clab-paste)$/i.test(part)
      && !/(^|[._-])(secrets?|credentials?|passwd|password|tokens?|private[_-]?key|api[_-]?key)([._-]|$)/i.test(part)
      && !/\.(pem|key|crt|pfx|p12|ppk|der|keystore|jks|sqlite\d?|db|log|kdbx|ovpn)$/i.test(part));
}

function safeContent(text: string) {
  return typeof text === 'string' && Buffer.byteLength(text) <= MAX_FILE && !text.includes('\0')
    && Buffer.from(text).toString() === text && safeTransferText(text).redactedCount === 0;
}

function safeImage(name: string, data: Buffer) {
  if (data.length > MAX_FILE) return false;
  const magic = data.subarray(0, 12).toString('hex');
  const supported = (/\.png$/i.test(name) && magic.startsWith('89504e470d0a1a0a'))
    || (/\.jpe?g$/i.test(name) && magic.startsWith('ffd8ff'))
    || (/\.gif$/i.test(name) && /^47494638(37|39)61/.test(magic))
    || (/\.webp$/i.test(name) && /^52494646.{8}57454250/.test(magic));
  return supported && !safeTransferText(data.toString('latin1')).redactedCount;
}

function validChange(name: string, change: NonNullable<Change>) {
  if (!hasOnlyFields(change, ['mode', 'text', 'binary']) || !['100644', '100755'].includes(change.mode)
    || typeof change.text !== 'string') return false;
  if (change.binary === undefined) return safeContent(change.text);
  const data = Buffer.from(change.text, 'base64');
  return change.binary === true && data.toString('base64') === change.text && safeImage(name, data);
}

export function validateWorkspace(value: WorkspaceDelta) {
  if (!hasOnlyFields(value, ['head', 'files', 'omitted', 'skipped']) || typeof value.head !== 'string'
    || !oid.test(value.head) || !Array.isArray(value.files) || value.files.length > MAX_FILES
    || !Number.isSafeInteger(value.omitted) || value.omitted < 0 || !Array.isArray(value.skipped)
    || value.skipped.length > Math.min(MAX_FILES, value.omitted) || !value.skipped.every(portable)) throw new Error('工作现场的格式或大小无效。');
  const seen = new Set<string>();
  for (const file of value.files) {
    if (!hasOnlyFields(file, ['path', 'staged', 'working', 'untracked', 'added'])
      || !portable(file.path) || seen.has(file.path.normalize().toLowerCase())
      || (file.added !== undefined && (file.added !== true || !file.staged))
      || (file.staged === undefined && file.working === undefined)
      || (file.untracked !== undefined && (file.untracked !== true || !file.working || !!file.staged))) {
      throw new Error('工作现场包含不安全的路径或变更。');
    }
    seen.add(file.path.normalize().toLowerCase());
    for (const change of [file.staged, file.working]) {
      if (change != null && !validChange(file.path, change)) {
        throw new Error('工作现场包含不支持的文件内容。');
      }
    }
  }
}

async function command(cwd: string, args: string[], input?: string) {
  const result = await git(['-c', 'core.hooksPath=/dev/null', ...args], cwd, input);
  if (!result.ok) throw new Error('Git 操作失败，请检查仓库、权限及文件大小后重试。');
  return result.stdout;
}

async function rootOf(directory: string) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.length > 2048 || /^[/\\]{2}/.test(directory)) {
    throw new Error('请输入 Git 仓库根目录的绝对路径。');
  }
  const root = await fs.realpath(directory);
  if (path.dirname(root) === root || !path.relative(homedir(), root) || /^[/\\]{2}/.test(root)
    || root.split(path.sep).some(part => /^(?:\.ssh|\.gnupg|\.aws|\.azure|\.codex|\.claude|\.gemini|\.kube|\.config)$/i.test(part))) {
    throw new Error('无法迁移系统或隐私目录。');
  }
  const top = (await command(root, ['rev-parse', '--show-toplevel'])).trim();
  if (!top || path.relative(root, await fs.realpath(top))) throw new Error('请选择 Git 仓库根目录。');
  return root;
}

async function headOf(root: string) {
  const head = (await command(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!oid.test(head)) throw new Error('无法读取 Git 基准提交。');
  return head;
}

export async function inspectTarget(directory: string, head: string) {
  const root = await rootOf(directory);
  if (await headOf(root) !== head) throw new Error('目标仓库 HEAD 与来源不一致，请先切换到相同提交。');
  return root;
}

// lstat each component. A symlink checked into the base commit must never serve
// as a parent for a file received from a peer.
async function checkedFile(root: string, name: string, create: boolean) {
  let file = root;
  const parts = name.split('/');
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part);
    const isFile = i === parts.length - 1;
    const stat = await fs.lstat(file).catch((err: NodeJS.ErrnoException) => {
      if (!create || err.code !== 'ENOENT') throw err;
      return undefined;
    });
    if (stat && (stat.isSymbolicLink() || (isFile ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory()))) {
      throw new Error('工作现场不能包含链接或特殊文件。');
    }
    if (!stat && !isFile) await fs.mkdir(file);
    if (isFile) return { file, stat };
  }
  throw new Error('无效的文件路径。');
}

async function readBlob(root: string, sha: string) {
  if (!oid.test(sha)) throw new Error('Git 暂存对象无效。');
  return new Promise<Buffer>((resolve, reject) => {
    execFile('git', ['cat-file', 'blob', sha], { cwd: root, encoding: 'buffer', maxBuffer: MAX_FILE,
      windowsHide: true, timeout: 15_000 }, (error, data) => {
      if (error) reject(new Error('无法读取暂存文件，单文件上限 2 MiB。'));
      else resolve(data);
    });
  });
}

async function hashImage(dir: string, text: string) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('git', ['hash-object', '-w', '--stdin'], { cwd: dir, windowsHide: true, timeout: 15_000 },
      (error, data) => error ? reject(new Error('无法暂存图片。')) : resolve(data.trim()));
    child.stdin?.on('error', () => {});
    child.stdin?.end(Buffer.from(text, 'base64'));
  });
}

async function deltas(root: string) {
  const changes = new Map<string, FileDelta>();
  const excluded = new Set<string>();
  let bytes = 0;
  const add = async (name: string, mode: string, sha?: string, untracked?: true, added = false) => {
    if (excluded.has(name)) return;
    if (!portable(name) || !['000000', '100644', '100755'].includes(mode)) {
      excluded.add(name);
      return;
    }
    const item: FileDelta = changes.get(name) ?? { path: name };
    let change: Change = null;
    if (mode !== '000000') {
      let data: Buffer;
      if (sha) data = await readBlob(root, sha);
      else {
        const { file, stat } = await checkedFile(root, name, false);
        if (!stat || stat.size > MAX_FILE) throw new Error('单文件上限 2 MiB，请调整文件或仅迁移会话。');
        data = await fs.readFile(file);
        if (untracked && stat.mode & 0o111 && process.platform !== 'win32') mode = '100755';
      }
      const text = data.toString();
      if (safeImage(name, data)) change = { mode, binary: true, text: data.toString('base64') };
      else if (Buffer.from(text).equals(data) && safeContent(text)) change = { mode, text };
      else {
        excluded.add(name);
        return;
      }
      bytes += data.length;
      if (bytes > MAX_TRANSFER) throw new Error('迁移数据超过 12 MiB。');
    }
    if (sha) item.staged = change;
    else item.working = change;
    if (untracked) item.untracked = true;
    if (added) item.added = true;
    changes.set(name, item);
    if (changes.size > MAX_FILES) throw new Error('变更超过 128 个文件，请拆分后重试。');
  };
  for (const staged of [true, false]) {
    const raw = await command(root, ['diff', '--raw', '--no-renames', '--no-ext-diff', '--no-abbrev', '-z',
      ...(staged ? ['--cached', 'HEAD'] : []), '--']);
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length - 1; i += 2) {
      const [oldMode, mode, , sha, status] = parts[i].split(' ');
      const name = parts[i + 1];
      if (!['A', 'D', 'M', 'T'].includes(status)) throw new Error('请先解决 Git 冲突再迁移。');
      if (![':000000', ':100644', ':100755'].includes(oldMode)) excluded.add(name);
      await add(name, mode, staged ? sha : undefined, undefined, staged && status === 'A');
    }
  }
  for (const name of (await command(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')) {
    if (name) await add(name, '100644', undefined, true);
  }
  const files = [...changes.values()].filter(item => !excluded.has(item.path)).sort((a, b) => a.path < b.path ? -1 : 1);
  return { files, omitted: excluded.size, skipped: [...excluded].filter(portable).slice(0, MAX_FILES).sort() };
}

export async function captureWorkspace(directory: string): Promise<WorkspaceDelta> {
  const root = await rootOf(directory);
  const release = reserveGitWrite(root);
  try {
    const head = await headOf(root);
    const result = { head, ...await deltas(root) };
    if (await headOf(root) !== head) throw new Error('工作现场已变化，请重新预览。');
    validateWorkspace(result);
    return result;
  } finally { release(); }
}

async function restoreFiles(dir: string, workspace: WorkspaceDelta) {
  const index: string[] = [];
  for (const item of workspace.files) {
    if (item.staged !== undefined) {
      const sha = !item.staged ? '0'.repeat(workspace.head.length) : item.staged.binary
        ? await hashImage(dir, item.staged.text)
        : (await command(dir, ['hash-object', '-w', '--stdin'], item.staged.text)).trim();
      if (!oid.test(sha)) throw new Error('无法恢复暂存文件。');
      index.push((item.staged?.mode ?? '0') + ' ' + sha + '\t' + item.path + '\0');
    }
    const final = item.working === undefined ? item.staged : item.working;
    const { file, stat } = await checkedFile(dir, item.path, true);
    if (stat) await fs.unlink(file);
    if (final) await fs.writeFile(file, final.binary ? Buffer.from(final.text, 'base64') : final.text,
      { flag: 'wx', mode: final.mode === '100755' ? 0o755 : 0o644 });
  }
  if (index.length) await command(dir, ['update-index', '-z', '--index-info'], index.join(''));
  const restored = await deltas(dir);
  if (restored.omitted || JSON.stringify(restored.files) !== JSON.stringify(workspace.files)) {
    throw new Error('目标 Git 状态与预览不一致，已取消迁移。请检查换行符、忽略规则和文件权限。');
  }
}

// Roll back only a pristine checkout or exactly the files we just restored.
// Preserve anything unexpected, including ignored files, a changed branch or
// an interrupted partial restore. The durable receipt points to it for review.
async function safeToRemove(dir: string, branch: string, workspace: WorkspaceDelta) {
  try {
    if (await headOf(dir) !== workspace.head
      || (await command(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() !== branch
      || await command(dir, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])) return false;
    const current = await deltas(dir);
    return !current.omitted && (!current.files.length || JSON.stringify(current.files) === JSON.stringify(workspace.files));
  } catch { return false; }
}

export async function withRestoredWorkspace<T>(baseDir: string, workspace: WorkspaceDelta, sessionId: string,
  save: (dir: string, branch: string) => T, planned: (dir: string, branch: string) => void): Promise<T> {
  validateWorkspace(workspace);
  const release = reserveGitWrite(baseDir);
  const nonce = randomUUID();
  const branch = 'clab/wt/transfer-' + nonce;
  const dir = path.join(worktreeRootOf(sessionId), nonce);
  let created = false;
  let branched = false;
  try {
    const root = await inspectTarget(baseDir, workspace.head);
    if (path.relative(root, baseDir)) throw new Error('目标目录已变化。');
    // Durably register ownership before creating anything. On an unclean exit
    // we expose this path for inspection without deleting or reapplying files.
    planned(dir, branch);
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await command(baseDir, ['worktree', 'add', '--detach', dir, workspace.head]);
    created = true;
    await command(dir, ['switch', '-c', branch]);
    branched = true;
    await restoreFiles(dir, workspace);
    await inspectTarget(baseDir, workspace.head);
    return save(dir, branch);
  } catch (error) {
    if (created && await safeToRemove(dir, branched ? branch : 'HEAD', workspace)) {
      await command(baseDir, ['worktree', 'remove', '--force', '--', dir]);
      if (branched) await command(baseDir, ['update-ref', '-d', 'refs/heads/' + branch, workspace.head]);
    }
    throw error;
  } finally { release(); }
}
