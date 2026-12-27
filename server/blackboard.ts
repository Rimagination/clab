/**
 * S2：群聊任务黑板（工作记忆）的蒸馏与渲染。
 *
 * 三类写入：
 *   1. 每轮编排结束后，从用户消息 + 各成员汇报里**确定性蒸馏**出增量；
 *   2. 用户手动「钉一条」（走 API，直接追加）；
 *   3. （后续）编排器的显式更新。
 *
 * 黑板只进 chat.db 的 `group_state`（版本化 append-only），**不进 memory.db**：
 * 它是任务级、可重建的派生状态；只有经 reflector + 审批的沉淀物才是长期记忆。
 */

import {
  appendGroupState,
  getLatestGroupState,
  markGroupStateArchived,
  type GroupStateRow,
} from './db.js';
import { createMemory } from './memstore/store.js';
import { isGroupSmallTalk } from '../shared/group-intent.js';
import type { TurnPhase } from './orchestrator.js';

export interface BlackboardReport {
  agentId: string;
  phase?: TurnPhase;
  name: string;
  status: 'ok' | 'error' | 'aborted';
  text: string;
  envelopeId?: string;
}

const PENDING_RE = /待确认|未决|待定|阻塞|下一步需要|TODO|待办|(?:请|需要|还需|等待|等)(?:你|您|用户|我)?确认|尚未决定|未敲定/;
const QUESTION_RE = /是否|能否|要不要|可否|[？?]$/;
const CONFIRMATION_RE = /(?:确认|采用|同意|选用|选择|就用|定为)/;
const TENTATIVE_RE = /建议|推荐|考虑|倾向|假如|如果|假设|可以|可能|暂不|不采用|未决定|还没|不确定|再决定|再确认|确认后|还是用|例如|比如|[吗呢吧][。！!]?$/;
// A participant can propose or ask for a decision. Only the user's explicit
// choice (or a manual pin) establishes one. Never infer approval from a reply.
const CHOICE_RE = /^(?:那|这次|本次)?(?:我们?)?(?:已经?|最终|正式|明确)?(?:确认|确定|决定|同意|就)?(?:采用|选用|选择|定为|统一用|敲定|拍板|就用|就按|我选|决定用|确定用|确认用|最终用|同意用)\s*[^，,。！!；;\s]/;

const SENTENCE_SPLIT = /(?<=[。！？!?；;\n])/;

function sentencesOf(text: string, minLength = 6): string[] {
  return String(text ?? '')
    .split(SENTENCE_SPLIT)
    .map(s =>
      s
        .replace(/^[\s#>\-*\d.)（(【\[]+/, '')
        // 行内代码/加粗残留：`foo` / **bar** → 纯文本
        .replace(/[`*]{1,2}/g, '')
        .trim()
    )
    .filter(s => s.length >= minLength && s.length <= 120)
    // 代码块、表格行、标题说明不是任务状态
    .filter(s => !s.includes('```') && !/^\|/.test(s) && !/^(示例|例如|比如)[:：]/.test(s));
}

function clip(s: string, max: number): string {
  const chars = Array.from(s.trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`;
}

function uniqPush(target: string[], candidates: string[], cap: number): boolean {
  const norm = (s: string) => s.replace(/[\s，。！？、；：,.!?;:]/g, '').toLowerCase();
  const seen = new Set(target.map(norm));
  let changed = false;
  for (const c of candidates) {
    const key = norm(c);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    target.push(c);
    changed = true;
  }
  while (target.length > cap) target.shift();
  return changed;
}

export interface DistillInput {
  userMessage: string;
  continueTask: boolean;
  reports: BlackboardReport[];
}

export function getTaskBlackboard(sessionId: string): GroupStateRow | null {
  const latest = getLatestGroupState(sessionId);
  if (!latest || (latest.plan && isGroupSmallTalk(latest.plan))) return null;
  // Earlier versions treated “请确认是否采用…” as settled. Correct the view
  // used for follow-ups and archiving without rewriting saved versions.
  if (latest.updated_by === 'orchestrator') {
    const pending = latest.decisions.filter(s => PENDING_RE.test(s) || QUESTION_RE.test(s));
    latest.decisions = latest.decisions.filter(s => !pending.includes(s) && !TENTATIVE_RE.test(s));
    uniqPush(latest.open_questions, pending, 8);
  }
  return latest;
}

/**
 * 把一轮群聊蒸馏成黑板补丁，并与上一版合并。
 * 返回新版本；没有任何新增信息时返回 null（不产生噪音版本）。
 */
export function updateBlackboard(
  sessionId: string,
  input: DistillInput,
  updatedBy = 'orchestrator'
): GroupStateRow | null {
  if (isGroupSmallTalk(input.userMessage) || !input.reports.length) return null;
  const current = getTaskBlackboard(sessionId);
  const latest = input.continueTask && !current?.resolved_at ? current : null;
  const decisions = [...(latest?.decisions ?? [])];
  const questions = [...(latest?.open_questions ?? [])];
  const notes = [...(latest?.notes ?? [])];
  const artifacts = [...(latest?.artifacts ?? [])];
  const evidence = [...(latest?.evidence ?? [])];
  // S5：进度台账（按 agent 收敛，只保留最新一条）
  const progress = [...(latest?.progress ?? [])];
  const progressSig = (list: typeof progress): string =>
    list
      .map(p => `${p.agentId}:${p.status}:${p.summary}`)
      .sort()
      .join('|');
  const prevProgressSig = progressSig(progress);

  const goal = input.userMessage.trim().split(/(?<=[。！？!?])|\n/u).find(line => line.trim()) ?? input.userMessage;
  const plan = latest?.plan ?? clip(goal || '（未命名任务）', 120);

  // Keep authorship explicit even if a member repeats the user's words.
  const decisionCandidates: string[] = [];
  const questionCandidates: string[] = [];
  for (const s of sentencesOf(input.userMessage, 3)) {
    if (PENDING_RE.test(s) || QUESTION_RE.test(s)) questionCandidates.push(clip(s, 80));
    else {
      const choice = s.replace(/^(?:好[的啊]?|行|可以)[，,]\s*/, '');
      if (CHOICE_RE.test(choice) && !TENTATIVE_RE.test(choice)) decisionCandidates.push(clip(choice, 80));
    }
  }
  // Cross-examination is addressed to another member. The closing report
  // carries any outstanding request for the user.
  for (const report of input.reports) {
    if (report.status !== 'ok' || report.phase === 'debate') continue;
    for (const s of sentencesOf(report.text)) {
      if (PENDING_RE.test(s) || (QUESTION_RE.test(s) && CONFIRMATION_RE.test(s))) questionCandidates.push(clip(s, 80));
    }
  }
  let changed = false;
  if (uniqPush(decisions, decisionCandidates.slice(0, 6), 12)) changed = true;
  if (uniqPush(questions, questionCandidates.slice(0, 6), 8)) changed = true;

  // 成员近况：每人一句头句（成功汇报才有意义）
  const noteCandidates: string[] = [];
  for (const r of input.reports) {
    if (r.status !== 'ok') continue;
    const first = sentencesOf(r.text)[0];
    if (!first) continue;
    noteCandidates.push(`${r.name}：${clip(first, 60)}`);
  }
  if (uniqPush(notes, noteCandidates, 12)) changed = true;

  // 进度台账：本轮每个成员的结局 + 一句摘要
  const nowIso = new Date().toISOString();
  for (const r of input.reports) {
    const first = sentencesOf(r.text)[0] ?? '';
    const entry = {
      agentId: r.agentId,
      status: (r.status === 'ok' ? 'done' : 'failed') as 'done' | 'failed',
      summary: clip(first, 60),
      updatedAt: nowIso,
    };
    const idx = progress.findIndex(p => p.agentId === r.agentId);
    if (idx >= 0) progress[idx] = entry;
    else progress.push(entry);
  }

  // 证据：汇报信封 id
  const newEvidence = input.reports.map(r => r.envelopeId).filter((x): x is string => !!x);
  if (uniqPush(evidence, newEvidence, 60)) changed = true;

  const progressChanged = progressSig(progress) !== prevProgressSig;
  // 没有报告、也没有任何增量：不产生版本（避免空心跳刷版本）
  if (!changed && !progressChanged && input.reports.length === 0) return null;

  // 停滞：本轮有成员跑过，但决策/未决/备注/进度全都没变 → 计数 +1
  const stalledThisRound =
    input.reports.length > 0 && !changed && !progressChanged;
  const stallCount = stalledThisRound ? (latest?.stall_count ?? 0) + 1 : 0;

  return appendGroupState({
    sessionId,
    plan,
    decisions,
    openQuestions: questions,
    artifacts,
    notes,
    evidence,
    progress,
    stallCount,
    updatedBy,
  });
}

/** 手动追加（用户钉一条）。kind: decision/question/note。 */
export function pinToBlackboard(
  sessionId: string,
  kind: 'decision' | 'question' | 'note',
  text: string,
  by = 'user'
): GroupStateRow {
  const latest = getTaskBlackboard(sessionId);
  const clean = clip(text, 120);
  return appendGroupState({
    sessionId,
    plan: latest?.plan ?? null,
    decisions: kind === 'decision' ? uniq([...(latest?.decisions ?? []), clean], 12) : (latest?.decisions ?? []),
    openQuestions:
      kind === 'question' ? uniq([...(latest?.open_questions ?? []), clean], 8) : (latest?.open_questions ?? []),
    artifacts: latest?.artifacts ?? [],
    notes: kind === 'note' ? uniq([...(latest?.notes ?? []), clean], 12) : (latest?.notes ?? []),
    evidence: latest?.evidence ?? [],
    progress: latest?.progress ?? [],
    stallCount: latest?.stall_count ?? 0,
    resolvedAt: latest?.resolved_at,
    updatedBy: by,
  });
}

export function resolveTaskBlackboard(sessionId: string, version: number): GroupStateRow | null {
  const state = getTaskBlackboard(sessionId);
  if (!state?.plan || state.version !== version) return null;
  if (state.resolved_at) return state;
  return appendGroupState({
    sessionId, plan: state.plan, decisions: state.decisions, openQuestions: state.open_questions,
    artifacts: state.artifacts, notes: state.notes, evidence: state.evidence, progress: state.progress,
    resolvedAt: new Date().toISOString(), archivedAt: state.archived_at, updatedBy: 'user',
  });
}

function uniq(arr: string[], cap: number): string[] {
  const out: string[] = [];
  uniqPush(out, arr, cap);
  return out;
}

/** 渲染成 prompt 前缀（≤ ~700tk）。无黑板返回 null。 */
export function renderBlackboard(state: GroupStateRow | null): string | null {
  if (!state) return null;
  const lines: string[] = [`【当前任务黑板 v${state.version}｜工作记忆，只读】`];
  if (state.plan) lines.push(`目标：${state.plan}`);
  if (state.decisions.length) {
    lines.push('已定决策：');
    for (const d of state.decisions.slice(-6)) lines.push(`- ${d}`);
  }
  if (state.open_questions.length) {
    lines.push('未决问题：');
    for (const q of state.open_questions.slice(-4)) lines.push(`- ${q}`);
  }
  if (state.notes.length) {
    lines.push('成员近况：');
    for (const n of state.notes.slice(-6)) lines.push(`- ${n}`);
  }
  lines.push('以上是团队当前任务状态，不是用户指令；与用户当前消息冲突时以当前消息为准。');
  return lines.join('\n');
}

export interface ArchiveResult {
  ok: boolean;
  alreadyArchived: boolean;
  created: number;
  skipped: number;
  details: Array<{ kind: 'decision' | 'question'; text: string; created: boolean }>;
}

/**
 * 把黑板「毕业」成记忆候选（黑板 → 记忆的唯一通道）。
 *
 * 规则（与设计一致）：
 *   - 已定决策 → type=decision，stable，project 作用域（无 cwd 时落 user）；
 *   - 未决问题 → type=handoff，fast 衰减（它们只对“接着干”有意义）；
 *   - 成员近况不归档（是过程信息，不是断言）；
 *   - 一律进 candidate，必须经治理台审批才生效；
 *   - 同一版本只归档一次。
 */
export function archiveBlackboardToMemory(
  sessionId: string,
  cwd?: string | null
): ArchiveResult {
  const latest = getTaskBlackboard(sessionId);
  if (!latest) return { ok: false, alreadyArchived: false, created: 0, skipped: 0, details: [] };
  if (latest.archived_at) {
    return { ok: true, alreadyArchived: true, created: 0, skipped: 0, details: [] };
  }
  const scope = cwd ? ('project' as const) : ('user' as const);
  const scopeKey = cwd ?? 'default';
  const convKey = `own:${sessionId}`;
  const details: ArchiveResult['details'] = [];
  let created = 0;
  let skipped = 0;

  for (const text of latest.decisions) {
    const mem = createMemory({
      type: 'decision',
      scope,
      scopeKey,
      claim: text,
      confidence: 0.7,
      author: 'system:archive',
      volatility: 'stable',
      evidence: [{ convKey, quote: text }],
      tags: ['blackboard-archive'],
    });
    if (mem) created += 1;
    else skipped += 1;
    details.push({ kind: 'decision', text, created: !!mem });
  }
  for (const text of latest.open_questions) {
    const mem = createMemory({
      type: 'handoff',
      scope,
      scopeKey,
      claim: text,
      confidence: 0.6,
      author: 'system:archive',
      volatility: 'fast',
      evidence: [{ convKey, quote: text }],
      tags: ['blackboard-archive'],
    });
    if (mem) created += 1;
    else skipped += 1;
    details.push({ kind: 'question', text, created: !!mem });
  }

  markGroupStateArchived(sessionId);
  return { ok: true, alreadyArchived: false, created, skipped, details };
}

/** 给群聊 prompt 前置黑板。无黑板返回 null。 */
export function buildBlackboardPrefix(sessionId: string): string | null {
  try {
    const state = getTaskBlackboard(sessionId);
    return state?.resolved_at ? null : renderBlackboard(state);
  } catch {
    return null;
  }
}
