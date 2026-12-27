import fs from 'node:fs';
import path from 'node:path';
import { rebuildTargets, scanPluginSkills, scanSkillDir, skillContentHash, type ScannedSkill } from './import.js';
import { isNativeKnowledgeExtension } from './inject.js';
import { scanSensitive } from './safety.js';
import { findItem, listSources, registerSource } from './store.js';
import { canLinkSkills, skillRoots, TARGETS, targetOf } from './targets.js';

type Entry = { name: string; sourceHash: string };
type Outcome = { outcome: 'linked' | 'present' | 'shared' } | { outcome: 'conflict'; error: string };
const conflict = (error: string): Outcome => ({ outcome: 'conflict', error });
const key = (name: string) => name.normalize().toLowerCase();
const real = fs.realpathSync.native;
const sameDir = (a: string, b: string) => path.relative(a, b) === '';

export function safeName(name: string) {
  return /^[\p{L}\p{N}_-][\p{L}\p{N}._ -]*$/u.test(name) && !/[. ]$/.test(name)
    && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name);
}

// 共享目录只参与查重。只在确认助手会读取的情况下才跳过个人链接。
const readsAgents = new Set(['codex', 'zcode', 'gemini', 'qwen', 'pi', 'cursor', 'opencode']);

function indexSkills(skills: ScannedSkill[]) {
  const names = new Map<string, ScannedSkill[]>();
  const hashes = new Set<string>();
  function add(s: ScannedSkill) {
    const id = key(s.name);
    names.set(id, [...(names.get(id) ?? []), s]);
    hashes.add(skillContentHash(s));
  }
  skills.forEach(add);
  return { add, named: (name: string) => names.get(key(name)) ?? [], hashes };
}

/** 单条与批量共用同一套检查。每批各目录只扫描一次，逐项写入前再核实源和目标。
 * 目录和文件均由服务端解析，不接受客户端路径，不复制、替换或清除已有文件。 */
export function linkSkills(from: string, to: string, entries: Entry[]) {
  const requests = new Map<string, Entry>();
  const ambiguous = new Set<string>();
  for (const entry of entries) {
    const id = key(entry.name);
    const first = requests.get(id);
    if (!first) requests.set(id, entry);
    else if (entry.sourceHash !== first.sourceHash || entry.name !== first.name) ambiguous.add(id);
  }
  const unique = [...requests.values()];
  const src = targetOf(from);
  const dest = targetOf(to);
  if (!src?.skillsDir || !dest?.skillsDir || from === to || !canLinkSkills(dest)) {
    return unique.map(({ name }) => ({ name, ...conflict('请选择不同的助手，目标需有可用的个人技能目录。') }));
  }
  const destRoot = dest.skillsDir;
  const read = (agent: string) => skillRoots(targetOf(agent)!).flatMap(root => scanSkillDir(agent, root));
  const sourceSkills = indexSkills(read(from));
  const existing = indexSkills(read(to));
  const shared = indexSkills([
    ...(readsAgents.has(to) ? read('agents') : []),
    ...(to === 'opencode' ? read('claude') : []),
  ]);
  const plugins = new Set(scanPluginSkills().filter(s => s.agentId === to)
    .map(s => key(s.name.slice(s.name.indexOf('/') + 1))));
  const libraries: string[] = [];
  for (const root of TARGETS.flatMap(skillRoots)) {
    try { libraries.push(real(root)); } catch { /* 未安装 */ }
  }
  const occupied = new Set(fs.existsSync(destRoot) ? fs.readdirSync(destRoot).map(key) : []);
  const parent = real(path.dirname(destRoot));

  function link({ name, sourceHash }: Entry): Outcome {
    if (!safeName(name) || ambiguous.has(key(name))) return conflict('技能名称无效或同名请求不一致。');
    const item = findItem('skill', name);
    if (!item) return conflict('扩展已变化，请刷新后再试。');
    if (item.blocked || isNativeKnowledgeExtension(name)) return conflict('受保护的技能不能直接同步。');
    const registered = listSources(item.id);
    const sources = registered.filter(s => s.agentId === from);
    const matches = sourceSkills.named(name);
    const source = matches[0];
    if (sources.length !== 1 || matches.length !== 1 || source.name !== name ||
        sources[0].contentHash !== sourceHash || skillContentHash(source) !== sourceHash ||
        !sameDir(sources[0].path, source.dirPath)) {
      return conflict('来源缺失、存在多份或内容已变化，请先审阅扩展变化。');
    }
    const dir = real(source.dirPath);
    const file = path.join(dir, 'SKILL.md');
    if (!libraries.some(root => sameDir(path.dirname(dir), root)) || !safeName(path.basename(dir)) ||
        !fs.lstatSync(file).isFile() || scanSensitive(source.raw).length || fs.readFileSync(file, 'utf8') !== source.raw) {
      return conflict('源技能不在受管目录、含敏感内容或已变化。');
    }
    const record = (target: ScannedSkill, outcome: 'linked' | 'present'): Outcome => {
      if (outcome === 'present' && registered.some(s => s.agentId === to &&
          s.contentHash === sourceHash && sameDir(s.path, target.dirPath))) return { outcome };
      if (!registerSource('skill', name, to, target.dirPath, sourceHash)) return conflict('请刷新扩展清单。');
      rebuildTargets(item.id, 'skill', to);
      return { outcome };
    };
    const found = existing.named(name);
    if (found.length) {
      if (found.length !== 1 || found[0].name !== name || skillContentHash(found[0]) !== sourceHash) {
        return conflict('目标已有同名的不同版本，已保留原版。');
      }
      return record(found[0], 'present');
    }
    if (existing.hashes.has(sourceHash)) return conflict('目标已通过其他名称使用这份技能。');
    const copies = shared.named(name);
    if (copies.some(s => skillContentHash(s) !== sourceHash)) return conflict('共享目录有同名的不同版本。');
    if (shared.hashes.has(sourceHash)) return { outcome: 'shared' };
    if (plugins.has(key(name))) return conflict('目标插件已提供同名技能。');

    if (!sameDir(parent, real(path.dirname(destRoot)))) return conflict('目标目录已变化，请刷新后再试。');
    if (!fs.existsSync(destRoot)) fs.mkdirSync(destRoot, { recursive: false });
    const root = real(destRoot);
    if (!fs.lstatSync(destRoot).isDirectory() || !sameDir(path.dirname(root), parent) ||
        sameDir(root, path.dirname(dir)) || sameDir(root, dir) || root.startsWith(dir + path.sep) ||
        occupied.has(key(name))) return conflict('目标位置已被占用，原文件和链接均未更改。');

    const target = path.join(root, name);
    try {
      fs.symlinkSync(dir, target, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return conflict('目标已有同名入口，请刷新清单。');
      return conflict('无法建立目录链接，请检查写入权限和文件系统。');
    }
    occupied.add(key(name));
    const resolved = real(target);
    if (!sameDir(resolved, dir) || fs.readFileSync(path.join(resolved, 'SKILL.md'), 'utf8') !== source.raw) {
      return conflict('已创建链接，但未能核对目标技能，请检查目录和扩展变化。');
    }
    const linked = { ...source, agentId: to, dirPath: resolved };
    existing.add(linked);
    return record(linked, 'linked');
  }

  return unique.map(entry => {
    try { return { name: entry.name, ...link(entry) }; }
    catch { return { name: entry.name, ...conflict('同步未能确认，请检查本机目录并刷新扩展。') }; }
  });
}

export function linkSkill(name: string, from: string, to: string, sourceHash: string) {
  return linkSkills(from, to, [{ name, sourceHash }])[0];
}
