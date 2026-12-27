import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseFrontmatter, rebuildTargets, scanSkillDir, skillContentHash } from './import.js';
import { isNativeKnowledgeExtension } from './inject.js';
import { safeName } from './link-skill.js';
import { scanSensitive } from './safety.js';
import { findItem, forgetSource, hashOf, listSources, registerSource } from './store.js';
import { canLinkSkills, skillRoots, TARGETS } from './targets.js';
import { compareSkillVersions, type SkillAction, type SkillChange, type SkillInstall } from '../../shared/skill-management.js';

const real = fs.realpathSync.native;
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const same = (a: string, b: string) => path.relative(a, b) === '';
const stale = '来源已变化，请刷新后重新确认。';
type Install = SkillInstall & { resolved: string; registered: string; itemId: string; original: string };

function version(raw: string) {
  const value = parseFrontmatter(raw).meta.version ??
    /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1].match(/^metadata:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+version:[ \t]*['"]?([\w.+-]+)/m)?.[1];
  return value && /^[vV]?\d[\w.+-]{0,38}$/.test(value) ? value : '';
}

function identity(entry: string) {
  const info = fs.lstatSync(entry);
  return hashOf(JSON.stringify([entry, real(entry), info.dev, info.ino, info.mtimeMs,
    fs.readFileSync(path.join(real(entry), 'SKILL.md'), 'utf8')]));
}

/** 必须从原始入口重新定位，不能把来源记录里的 realpath 当成可移动路径。 */
function inventory() {
  const roots = TARGETS.flatMap(t => skillRoots(t).flatMap(root => {
    try { return [real(root)]; } catch { return []; }
  }));
  const scanned = TARGETS.flatMap(t => skillRoots(t).flatMap(root =>
    scanSkillDir(t.agentId, root).flatMap(skill => {
      try { return [{ t, root, skill, entry: skill.entryPath!, resolved: real(skill.dirPath) }]; }
      catch { return []; }
    })));
  const rows: Install[] = [];
  for (const { t, root, skill, entry, resolved } of scanned) {
    const { name, agentId } = skill;
    const item = findItem('skill', name);
    if (!item || !safeName(name)) continue;
    const sources = listSources(item.id).filter(s => s.agentId === agentId);
    const original = sources.find(s => same(s.path, skill.dirPath));
    if (!original) continue;
    try {
      const linked = fs.lstatSync(entry).isSymbolicLink();
      const hash = skillContentHash(skill);
      const dependents = scanned.filter(other => other.entry !== entry && same(other.resolved, resolved) &&
        (!linked || same(realParentLink(other.entry), entry))).map(other => other.t.agentId);
      const unsafe = sources.length !== 1 || scanned.some(other => other.entry !== entry &&
        other.t === t && other.skill.name === name) ? '同名入口不唯一'
        : original.contentHash !== hash ? '文件有变化，请先审阅'
        : isNativeKnowledgeExtension(name) ? '内置知识库能力'
        : item.blocked || scanSensitive(skill.raw).length ? '含敏感信息，请在原助手中管理'
        : !safeName(path.basename(entry)) || !fs.lstatSync(path.join(resolved, 'SKILL.md')).isFile()
          ? '目录结构不支持管理' : '';
      const protectedReason = unsafe || (agentId === 'agents' ? '共享目录由原安装工具管理'
        : !canLinkSkills(t) || root !== t.skillsDir ? '只读来源'
        : !linked && fs.existsSync(path.join(resolved, '.git')) ? '独立 Git 仓库'
        : dependents.length ? '仍有其他助手依赖此目录' : '');
      const stamp = identity(entry);
      rows.push({
        name, agentId, token: hashOf(agentId + stamp), path: entry, resolved, registered: original.path,
        linked, version: version(skill.raw), hash, itemId: item.id, original: stamp,
        protected: protectedReason || undefined, dependents,
        canProvide: !unsafe && roots.some(base => same(base, path.dirname(resolved))),
      });
    } catch { /* 刚好被移动的入口不提供操作 */ }
  }
  return rows;
}

function realParentLink(entry: string) {
  try { return path.resolve(path.dirname(entry), fs.readlinkSync(entry)); } catch { return entry; }
}

export function skillInstalls(): SkillInstall[] {
  return inventory().map(({ resolved, registered, itemId, original, ...row }) => row);
}

const undo = new Map<string, { target: Install; backup: string; parent: string; slot: string; current?: string; replacement?: string }>();

function reconcile(target: Install, previous: string, next?: string) {
  forgetSource(target.itemId, target.agentId, previous);
  if (next) registerSource('skill', target.name, target.agentId, next, skillContentHash({
    raw: fs.readFileSync(path.join(next, 'SKILL.md'), 'utf8'),
  }));
  rebuildTargets(target.itemId, 'skill', target.agentId);
}

export function backupSkill(entry: string) {
  const parent = path.dirname(path.dirname(entry));
  const root = path.join(parent, '.clab-skill-backups');
  if (!stat(root)) fs.mkdirSync(root, { mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory() || !same(real(parent), path.dirname(real(root)))) throw Error('备份目录不可用');
  return path.join(fs.mkdtempSync(path.join(root, 'saved-')), path.basename(entry));
}

/** 卸载只移动选中的目录或链接。每个备份槽独占，先前内容永不就地覆盖。 */
export function manageSkills(actions: SkillAction[], uninstall: boolean): SkillChange[] {
  const all = new Map(inventory().map(s => [s.token, s]));
  const requested = new Set(actions.map(a => a.target));
  return actions.map(({ target, source }) => {
    const row = all.get(target);
    const next = uninstall ? undefined : source && all.get(source);
    if (!row || row.protected) return { target, error: row?.protected || stale };
    if (!uninstall && (!next || !next.canProvide || next.name !== row.name || requested.has(next.token) ||
        next.hash === row.hash || same(next.resolved, row.resolved))) return { target, error: '请选择不同版本的可靠来源。' };
    if (next && (compareSkillVersions(next.version, row.version) ?? 0) < 0) return { target, error: '已保留较新版本。' };
    let backup: string | undefined;
    try {
      if (identity(row.path) !== row.original || (next && identity(next.path) !== next.original)) return { target, error: stale };
      backup = backupSkill(row.path);
      fs.renameSync(row.path, backup);
      if (next) {
        fs.symlinkSync(next.resolved, row.path, process.platform === 'win32' ? 'junction' : 'dir');
        if (!same(real(row.path), next.resolved)) throw Error(stale);
      }
      reconcile(row, row.registered, next ? next.resolved : undefined);
      const id = randomUUID();
      undo.set(id, { target: row, backup, parent: real(path.dirname(row.path)), slot: real(path.dirname(backup)),
        current: next ? identity(row.path) : undefined, replacement: next ? next.resolved : undefined });
      return { target, undo: id, backup };
    } catch {
      if (backup && stat(backup) && !stat(row.path)) {
        try { fs.renameSync(backup, row.path); } catch { /* 返回恢复位置 */ }
      }
      return { target, error: '操作未能完成，请检查目录是否被占用。', backup: backup && stat(backup) ? backup : undefined };
    }
  });
}

export function undoSkill(id: string) {
  const record = undo.get(id);
  if (!record) return false;
  const { target, backup, current, replacement } = record;
  if (findItem('skill', target.name)?.id !== target.itemId || !stat(backup) ||
      (current ? identity(target.path) !== current : !!stat(target.path))) return false;
  if (!same(real(path.dirname(target.path)), record.parent) || !same(real(path.dirname(backup)), record.slot)) return false;
  const saved = path.join(path.dirname(backup), 'replacement');
  if (stat(saved)) return false;
  if (current) fs.renameSync(target.path, saved);
  try {
    fs.renameSync(backup, target.path);
  } catch {
    if (current && !stat(target.path)) fs.renameSync(saved, target.path);
    throw Error(stale);
  }
  undo.delete(id);
  reconcile(target, replacement ?? target.registered, target.registered);
  return true;
}
