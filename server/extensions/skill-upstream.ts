import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { homeDir } from './targets.js';
import { backupSkill, skillInstalls } from './skill-management.js';
import { parseFrontmatter, refreshItem } from './import.js';
import { safeName } from './link-skill.js';
import { findItem, registerSource, hashOf } from './store.js';
import { scanSensitive } from './safety.js';
import { hasActiveWork } from '../run-hub.js';
import { compareSkillVersions, type UpstreamSkill } from '../../shared/skill-management.js';

type Locked = { sourceType: string; source: string; skillPath: string; skillFolderHash: string; ref?: string; updatedAt: string };
type TreeEntry = { path: string; sha: string; type: string; mode: string; size: number };
type Tree = { sha: string; tree: TreeEntry[]; truncated?: boolean };
const lockFile = path.join(homeDir(), '.agents', '.skill-lock.json');
const root = path.join(homeDir(), '.agents', 'skills');
const sha = /^[0-9a-f]{40}$/;
const verified = new Map<string, string>();

function lock() {
  const text = fs.readFileSync(lockFile, 'utf8');
  const data = JSON.parse(text) as { version: number; skills: Record<string, Locked> };
  if (!data.skills || data.version !== 3) throw Error('暂不支持此来源记录。');
  return { text, data };
}

function supported(entry: Locked, name: string) {
  return entry?.sourceType === 'github' && /^[\w-]+\/[\w][\w.-]*$/.test(entry.source) &&
    typeof entry.skillPath === 'string' && /(^|\/)SKILL\.md$/i.test(entry.skillPath) &&
    !entry.skillPath.split('/').some(s => s === '..' || !s) && sha.test(entry.skillFolderHash) &&
    (!entry.ref || /^[\w/-][\w/.-]*$/.test(entry.ref)) && safeName(name) &&
    fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() &&
    fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isDirectory();
}

// 仅按本机安装工具记录的公开 GitHub 仓库读取。无凭据，不跟随跳转，不执行下载内容。
async function github(repo: string, route: string, raw = false) {
  const response = await fetch('https://api.github.com/repos/' + repo + '/git/' + route, {
    signal: AbortSignal.timeout(12000), redirect: 'error',
    headers: { accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' },
  });
  if (!response.ok) throw Error('GitHub 查询失败（' + response.status + '）');
  return response;
}

async function tree(repo: string, ref: string): Promise<Tree> {
  const data = await (await github(repo, 'trees/' + encodeURIComponent(ref) + '?recursive=1')).json() as Tree;
  if (!sha.test(data.sha) || !Array.isArray(data.tree) || data.truncated) throw Error('仓库清单不完整');
  return data;
}

export async function checkUpstream() {
  if (!fs.existsSync(lockFile)) return [];
  const { data } = lock();
  const installs = skillInstalls();
  const trees = new Map<string, Promise<Tree>>();
  const results: UpstreamSkill[] = [];
  const jobs = Object.entries(data.skills).filter(([name, e]) =>
    supported(e, name) && installs.some(s => s.name === name && s.agentId === 'agents' && s.canProvide));
  async function next() {
    while (jobs.length) {
      const [name, entry] = jobs.shift()!;
      const ref = entry.ref || 'HEAD';
      const repo = entry.source;
      const id = repo + '@' + ref;
      const agents = installs.find(s => s.name === name && s.agentId === 'agents')!.dependents;
      const row = { name, repo, agents, current: entry.skillFolderHash, latest: '' };
      try {
        if (!trees.has(id)) trees.set(id, tree(repo, ref));
        const files = (await trees.get(id))!;
        const parent = path.posix.dirname(entry.skillPath);
        const latest = parent === '.' ? files.sha : files.tree.find(f => f.type === 'tree' && f.path === parent)?.sha;
        if (!latest || !sha.test(latest)) throw Error('来源中未找到原技能目录');
        verified.set(name, JSON.stringify([entry, latest]));
        results.push({ ...row, latest });
      } catch (e) {
        results.push({ ...row, error: (e as Error).message === 'fetch failed' ? '无法连接 GitHub' : (e as Error).message });
      }
    }
  }
  await Promise.all([next(), next(), next()]);
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

function filesIn(tree: Tree, expected: string) {
  const files = new Map<string, TreeEntry>();
  let size = 0;
  if (tree.sha !== expected) throw Error('来源已变化');
  for (const entry of tree.tree) {
    if (entry.type === 'tree') continue;
    if (!['100644', '100755'].includes(entry.mode) || entry.type !== 'blob' || !sha.test(entry.sha) ||
        entry.path.split('/').some(s => !safeName(s)) || !Number.isSafeInteger(entry.size) ||
        entry.size < 0 || entry.size > 5_000_000 || (size += entry.size) > 24_000_000 || files.size >= 250) {
      throw Error('含特殊路径、链接或大文件，请用原安装工具更新');
    }
    files.set(entry.path, entry);
  }
  if (!files.has('SKILL.md')) throw Error('缺少技能说明');
  return files;
}

function gitBlob(bytes: Buffer) {
  return createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

function verifyLocal(dir: string, files: Map<string, TreeEntry>) {
  const changed = Error('检测到本地修改，已跳过');
  if (!fs.lstatSync(dir).isDirectory()) throw changed;
  const remaining = new Map(files);
  function walk(base: string) {
    for (const file of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
      const rel = base + file.name;
      if (file.isDirectory() && !file.isSymbolicLink()) {
        if (![...remaining.keys()].some(k => k.startsWith(rel + '/'))) throw changed;
        walk(rel + '/');
      } else {
        const known = remaining.get(rel);
        const full = path.join(dir, rel);
        if (!file.isFile() || !known || fs.lstatSync(full).size !== known.size ||
            gitBlob(fs.readFileSync(full)) !== known.sha) throw changed;
        remaining.delete(rel);
      }
    }
  }
  walk('');
  if (remaining.size) throw changed;
}

/** 下载到备份槽，确认旧版本完整且运行空闲后才切换。共享根只更新一次。 */
export async function updateUpstream(name: string, latest: string) {
  const { data } = lock();
  const entry = data.skills[name];
  if (!supported(entry, name) || !sha.test(latest) || entry.skillFolderHash === latest ||
      verified.get(name) !== JSON.stringify([entry, latest])) throw Error('请重新检查来源版本');
  const dir = path.join(root, name);
  const placement = fs.realpathSync.native(dir);
  const current = await tree(entry.source, entry.skillFolderHash);
  const old = filesIn(current, entry.skillFolderHash);
  verifyLocal(dir, old);
  const next = filesIn(await tree(entry.source, latest), latest);
  const downloaded = new Map<string, Buffer>();
  for (const [rel, item] of next) {
    const bytes = old.get(rel)?.sha === item.sha ? fs.readFileSync(path.join(dir, rel))
      : Buffer.from(await (await github(entry.source, 'blobs/' + item.sha, true)).arrayBuffer());
    if (item.size !== bytes.length || gitBlob(bytes) !== item.sha) throw Error('文件校验未通过');
    downloaded.set(rel, bytes);
  }
  const raw = downloaded.get('SKILL.md')!.toString('utf8');
  const meta = parseFrontmatter(raw).meta;
  if ((meta.name || name) !== name || scanSensitive(raw).length) throw Error('名称变化或含敏感内容');
  const installed = parseFrontmatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).meta;
  if ((compareSkillVersions(meta.version || '', installed.version || '') ?? 0) < 0) throw Error('已保留较新版本');
  const latestLock = lock();
  const rows = skillInstalls().filter(s => s.name === name && fs.realpathSync.native(s.path) === placement);
  if (verified.get(name) !== JSON.stringify([latestLock.data.skills[name], latest]) ||
      !rows.some(s => s.agentId === 'agents' && s.canProvide) ||
      fs.realpathSync.native(dir) !== placement || !fs.lstatSync(lockFile).isFile()) throw Error('安装位置或版本已变化');
  if (hasActiveWork()) throw Error('请在任务结束后更新');
  verifyLocal(dir, old);
  const backup = backupSkill(dir);
  const slot = path.dirname(backup);
  const stage = path.join(slot, '.incoming');
  const lockCopy = path.join(slot, '.new-lock');
  for (const [rel, bytes] of downloaded) {
    const file = path.join(stage, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: next.get(rel)!.mode === '100755' ? 0o755 : 0o644 });
  }
  latestLock.data.skills[name].skillFolderHash = latest;
  latestLock.data.skills[name].updatedAt = new Date().toISOString();
  fs.writeFileSync(path.join(slot, '.old-lock'), latestLock.text, { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(lockCopy, JSON.stringify(latestLock.data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  verifyLocal(dir, old);
  fs.renameSync(dir, backup);
  try {
    fs.renameSync(stage, dir);
    if (fs.readFileSync(lockFile, 'utf8') !== latestLock.text) throw Error('安装清单已变化');
    fs.renameSync(lockCopy, lockFile);
  } catch (error) {
    if (!fs.existsSync(stage)) fs.renameSync(dir, stage);
    if (!fs.existsSync(dir)) fs.renameSync(backup, dir);
    throw error;
  }
  verified.delete(name);
  for (const row of rows) registerSource('skill', name, row.agentId, row.linked ? placement : row.path, hashOf(raw));
  if (!findItem('skill', name)?.locallyModified) refreshItem('skill', name);
  return { backup };
}
