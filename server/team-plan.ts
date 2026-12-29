import type { AgentCapability } from './agents/types.js';
import type { OrchestratorDeps } from './orchestrator.js';

export interface MemberHistory {
  successes: number;
  failures: number;
  medianUSD?: number;
  medianFirstTextMs?: number;
  quality?: number;
}

export interface TeamTask {
  id: string;
  assigned?: string;
  preferred?: string;
  subtask: string;
  acceptance: string;
  dependsOn: string[];
  writes: string[];
  requires: AgentCapability[];
  covers: string[];
}

export interface TeamEvent {
  kind: 'question' | 'answer' | 'transfer' | 'review' | 'delivery';
  task: string;
  from: string;
  to: string;
  text: string;
  score?: number;
  accepted?: boolean;
}

const capabilities = ['chat', 'code', 'tools', 'write', 'image', 'video', 'search'] as const;
const key = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const symbol = /^[a-zA-Z0-9_-]{1,48}$/;
const text = (value: unknown, limit: number) =>
  typeof value === 'string' && value.length <= limit ? value.trim() : '';

function strings(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 24 || value.some(it => !text(it, 240)))
    throw new Error(field + ' 必须为短文本列表');
  return [...new Set(value.map(it => it.trim()))];
}

function fileKey(value: string) {
  const parts = key(value).replaceAll('\\', '/').split('/').filter(s => s !== '.');
  if (parts.some(s => !s || s === '..' || s.includes(':')) || !parts.length)
    throw new Error('写入范围需要项目内相对路径');
  return parts.join('/');
}

/** Model-produced paths are lock labels only. Never open or resolve them on disk. */
export function overlappingFiles(a: TeamTask, b: TeamTask) {
  return a.writes.some(x => b.writes.some(y => x === y || x.startsWith(y + '/') || y.startsWith(x + '/')));
}

export function declaredFile(file: string, writes: string[]) {
  const path = key(file);
  return writes.some(item => path === item || path.startsWith(item + '/'));
}

export function readTeamPlan(plan: Record<string, unknown> | null, members: string[], display: (id: string) => string) {
  if (!plan || !Array.isArray(plan.assignments) || !plan.assignments.length || plan.assignments.length > 8)
    throw new Error('分工需要 1 到 8 项任务');
  const requirements = strings(plan.requirements, 'requirements');
  const ids = new Set<string>();
  const aliases = new Map<string, string>();
  const tasks: TeamTask[] = [];
  for (const [i, raw] of plan.assignments.entries()) {
    if (!raw || typeof raw !== 'object') throw new Error('任务格式不正确');
    const id = raw.id === undefined ? 't' + (i + 1) : text(raw.id, 48);
    if (!symbol.test(id) || ids.has(id)) throw new Error('任务编号无效或重复');
    ids.add(id);
    const subtask = text(raw.subtask, 1400);
    const acceptance = raw.acceptance === undefined ? subtask : text(raw.acceptance, 1400);
    if (!subtask || !acceptance) throw new Error(id + ' 缺少交付物或验收要求');
    const agent = text(raw.agentId, 160);
    const preferred = !agent || agent === 'auto' ? undefined :
      members.find(x => x === agent) ?? members.find(x => display(x) === agent);
    if (agent && agent !== 'auto' && !preferred) throw new Error(id + ' 指定了候选范围外的成员');
    const requires = strings(raw.requires, 'requires') as AgentCapability[];
    if (requires.some(c => !capabilities.includes(c))) throw new Error(id + ' 指定了未知能力');
    const covers = strings(raw.covers, 'covers');
    if (covers.some(c => !requirements.includes(c))) throw new Error(id + ' 引用了未列出的要求');
    const task: TeamTask = { id, preferred, subtask, acceptance, requires, covers,
      dependsOn: strings(raw.dependsOn, 'dependsOn'), writes: strings(raw.writes, 'writes').map(fileKey) };
    const copy = tasks.find(t => key(t.subtask) === key(subtask));
    if (copy) {
      const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
      if (key(copy.acceptance) !== key(acceptance) || !same(copy.dependsOn, task.dependsOn) ||
          !same(copy.writes, task.writes) || !same(copy.requires, requires))
        throw new Error(id + ' 和 ' + copy.id + ' 分工重复但要求不一致');
      aliases.set(id, copy.id);
      copy.covers = [...new Set([...copy.covers, ...covers])];
    } else tasks.push(task);
  }
  if (requirements.some(r => !tasks.some(t => t.covers.includes(r)))) throw new Error('有原始要求未分配给任何任务');
  for (const task of tasks) {
    task.dependsOn = [...new Set(task.dependsOn.map(id => aliases.get(id) ?? id))];
    if (task.dependsOn.some(id => !ids.has(id))) throw new Error(task.id + ' 的前置任务不存在');
  }
  const done = new Set<string>();
  while (done.size < tasks.length) {
    const next = tasks.find(t => !done.has(t.id) && t.dependsOn.every(id => done.has(id)));
    if (!next) throw new Error('任务之间存在循环依赖');
    done.add(next.id);
  }
  return { tasks, aliases };
}

/** A prior with two successes and two failures keeps a single call from dominating.
 * Compare only reported USD prices. Missing data gets no discount or penalty. */
export function rankMembers(ids: string[], task: TeamTask, deps: Pick<OrchestratorDeps,
  'isUsable'|'canWork'|'capabilities'|'history'|'skillScore'|'economyCost'>, busy: Set<string>) {
  const candidates = ids.filter(id => (!task.assigned || task.assigned === id) && deps.isUsable(id) && (deps.canWork?.(id) ?? true) &&
    task.requires.every(c => deps.capabilities?.(id).includes(c)));
  const costs = candidates.map(id => deps.history?.(id)?.medianUSD).filter((v): v is number => v != null);
  const high = Math.max(...costs), low = Math.min(...costs);
  const timings = candidates.map(id => deps.history?.(id)?.medianFirstTextMs).filter((v): v is number => v != null);
  const slow = Math.max(...timings), fast = Math.min(...timings);
  return candidates.map(id => {
    const history = deps.history?.(id);
    const skill = Math.min(12, Math.max(0, deps.skillScore?.(id, task.subtask) ?? 0));
    const reliability = history ? (history.successes + 2) / (history.successes + history.failures + 4) : 0.5;
    const price = history?.medianUSD;
    const economy = price != null && high > low ? 1 - 2 * (price - low) / (high - low) : 0;
    const latency = history?.medianFirstTextMs;
    const speed = latency != null && slow - fast >= 500 ? 0.4 - 0.8 * (latency - fast) / (slow - fast) : 0;
    const score = skill + 8 * (reliability - 0.5) + ((history?.quality ?? 75) - 75) / 20 +
      speed + economy + (id === task.preferred ? 1 : 0) - (busy.has(id) ? 2 : 0);
    const priceRatio = deps.economyCost?.(id);
    const reasons = [
      priceRatio === -1 ? '预估超预算或缺少报价' : priceRatio ? '预算优先' : '',
      task.requires.length ? '能力 ' + task.requires.join('/') : '',
      skill ? '技能 ' + skill : '',
      history ? '近期成功 ' + history.successes + '/' + (history.successes + history.failures) : '',
      history?.quality != null ? '验收均分 ' + Math.round(history.quality) : '',
      price != null ? '每次费用中位数 $' + Number(price.toPrecision(4)) : '',
      latency != null ? '首字中位耗时 ' + (latency/1000).toFixed(1) + ' 秒' : '',
    ].filter(Boolean);
    const expense = priceRatio === -1 ? Infinity : priceRatio ?? 0;
    return { id, score, expense, reason: reasons.join('，') || (id === task.preferred ? '按主控建议' : '按可用成员顺序') };
  }).sort((a, b) => a.expense - b.expense || b.score - a.score);
}

