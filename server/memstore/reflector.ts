/**
 * Reflector：从会话账本（library.db）提炼记忆候选。
 *
 * v1 是**启发式**反射器（确定性、零模型调用、可离线跑）：
 *   - 只从显式信号抽取：用户说"记住/以后都/我们决定/不对，其实是…"等；
 *   - 每条候选都带证据（conv_key + msg_seq + 原句）；
 *   - 与已有 active 记忆高度相似但内容不同的 → 建 conflict，不覆盖；
 *   - 去重由 store.createMemory 的 normalized_claim 不变式兜底。
 *
 * 后续可把 extractClaims() 换成小模型实现（接口不变），
 * 但"候选 + 证据 + 人工/策略审批"这条治理链不变。
 */

import { skipLearningText } from '../assistant/observations.js';
import { listConversations, getConversation } from '../library/store.js';
import { ASSISTANT_MEMORY_SOURCE } from '../../shared/assistant-session.js';
import { redactForStorage } from '../kb/redact.js';
import {
  createMemory,
  createConflict,
  findSimilarActive,
  setMeta,
  getMeta,
  type MemoryScope,
  type MemoryType,
} from './store.js';

export interface ReflectSummary {
  scannedConversations: number;
  scannedMessages: number;
  candidates: number;
  conflicts: number;
  skipped: number;
  elapsedMs: number;
  since: string | null;
}

interface CandidateDraft {
  type: MemoryType;
  scope: MemoryScope;
  scopeKey: string | null;
  claim: string;
  confidence: number;
  volatility: 'stable' | 'slow' | 'fast';
  evidence: { convKey: string; msgSeq: number; quote: string };
}

const SENTENCE_SPLIT = /(?<=[。！？!?；;\n])/;

const RULES: Array<{
  re: RegExp;
  type: MemoryType;
  scope: 'project-or-user' | 'project' | 'user';
  confidence: number;
  volatility: 'stable' | 'slow' | 'fast';
}> = [
  // 显式要求记住
  {
    re: /^(?:(?:请你?|帮我|务必|以后要)\s*)*(?:记住|记一下|牢记|别忘了|记得|remember that )/i,
    type: 'preference',
    scope: 'project-or-user',
    confidence: 0.75,
    volatility: 'stable',
  },
  // 今后一律
  {
    re: /^(?:(?:以后|今后|后续|每次).{0,35}(?:都|时|一律|统一|始终|优先)|从现在起|一律用|统一用|我更?偏好|我习惯|i prefer |from now on )/i,
    type: 'preference',
    scope: 'project-or-user',
    confidence: 0.7,
    volatility: 'stable',
  },
  // 决策
  {
    re: /(我们(决定|采用|改用|就用|选)|决定(用|选|采用)|拍板|方案定为|最终选)/,
    type: 'decision',
    scope: 'project',
    confidence: 0.72,
    volatility: 'stable',
  },
  // 纠正
  {
    re: /(不对[,，]?|错了|不是.{1,24}而是|实际上是[：:]|应该是[^。]{0,12}(不是|而是))/,
    type: 'fact',
    scope: 'project',
    confidence: 0.6,
    volatility: 'slow',
  },
  // Explicit assignments can describe any project's conventions.
  {
    re: /^[\p{L}][\p{L}\p{N} _-]{1,24}(?:设为|设置为|定义为|采用|指定为|固定为|以.+为准| is set to )[^。！？?!]{2,80}/iu,
    type: 'fact',
    scope: 'project',
    confidence: 0.55,
    volatility: 'slow',
  },
  // 禁止/避免（坑）：必须是祈使句开头，且不是「别的/别人」这类词
  {
    re: /^(不要|别(?!的|人)|禁止|不能|避免|切勿|勿)/,
    type: 'gotcha',
    scope: 'project',
    confidence: 0.6,
    volatility: 'slow',
  },
];

const NOISE_RE =
  /system-reminder|pending\]|Called the |Tool result|Tool output|^#{1,3} |```|\|\s*---/;

function cleanClaim(sentence: string): string {
  return sentence
    .replace(/^[\s\-*\d.)（(【[]+/, '')
    .replace(/^\[[^\]]{1,24}\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function isNoisySentence(raw: string): boolean {
  if (NOISE_RE.test(raw)) return true;
  // 大段粘贴（代码/日志/表格）不参与记忆抽取
  if (raw.length > 200) return true;
  const codeish = (raw.match(/[{}<>`=$]/g) || []).length;
  if (codeish > raw.length * 0.08) return true;
  // 报告体/转述句（含箭头、引号包裹的转述）不是用户断言
  if (/→/.test(raw)) return true;
  if (/^["“].*["”]$/.test(raw.trim())) return true;
  if (/Reported |new error appeared|after restart/i.test(raw)) return true;
  return false;
}

function extractFromText(
  text: string,
  conv: { conv_key: string; project_dir: string | null },
  msgSeq: number
): CandidateDraft[] {
  const drafts: CandidateDraft[] = [];
  const sentences = text.split(SENTENCE_SPLIT).map(s => s.trim()).filter(Boolean);
  for (const raw of sentences) {
    if (isNoisySentence(raw) || skipLearningText(raw)) continue;
    const claim = cleanClaim(raw);
    if (claim.length < 8) continue;
    if (Array.from(claim).length > 120) continue;
    // 跳过疑问句（用户提问不是断言）
    if (/[？?]$/.test(raw)) continue;
    // 纯指令型闲聊（继续/好的）不提取
    if (/^(继续|好的|可以|开始|重来|不需要|需要)$/.test(claim)) continue;
    for (const rule of RULES) {
      if (!rule.re.test(raw)) continue;
      if (rule.confidence < 0.55) continue;
      // Require a substantive instruction, independent of the field it concerns.
      if (rule.type === 'preference' || rule.type === 'gotcha') {
        const body = claim.replace(rule.re, '').replace(/^[，,：:\s]+/, '').split(/[，,。；;]/, 1)[0].trim();
        if (body.replace(/[^\p{L}]/gu, '').length < 4) continue;
      }
      const hasProject = !!conv.project_dir;
      let scope: MemoryScope;
      let scopeKey: string | null;
      if (rule.scope === 'user' || (rule.scope === 'project-or-user' && !hasProject)) {
        scope = 'user';
        scopeKey = 'default';
      } else {
        scope = 'project';
        scopeKey = conv.project_dir || '';
      }
      drafts.push({
        type: rule.type,
        scope,
        scopeKey,
        claim,
        confidence: rule.confidence,
        volatility: rule.volatility,
        evidence: { convKey: conv.conv_key, msgSeq, quote: claim },
      });
      break; // 一句话只产出一条候选
    }
  }
  return drafts;
}

function persist(draft: CandidateDraft): { created: boolean; conflicted: boolean } {
  const existing = findSimilarActive(draft.scope, draft.scopeKey, draft.type, draft.claim);
  const mem = createMemory({
    type: draft.type,
    scope: draft.scope,
    scopeKey: draft.scopeKey,
    claim: draft.claim,
    confidence: draft.confidence,
    author: 'system:reflector',
    volatility: draft.volatility,
    evidence: [draft.evidence],
    tags: ['reflector'],
  });
  if (!mem) return { created: false, conflicted: false };
  let conflicted = false;
  for (const other of existing.slice(0, 1)) {
    createConflict(other.id, mem.id, 'claim');
    conflicted = true;
  }
  return { created: true, conflicted };
}

export function reflectOne(convKey: string, include?: (at: number | null, content: string) => boolean): { scanned: number; candidates: number; conflicts: number; skipped: number } {
  if (convKey === ASSISTANT_MEMORY_SOURCE) return { scanned: 0, candidates: 0, conflicts: 0, skipped: 0 };
  const { conv, messages } = getConversation(convKey);
  if (!conv || !messages.length) return { scanned: 0, candidates: 0, conflicts: 0, skipped: 0 };
  let candidates = 0;
  let conflicts = 0;
  let skipped = 0;
  let scanned = 0;
  for (const m of messages) {
    if (m.role !== 'user' || (include && !include(m.ts ?? null, m.content))) continue;
    scanned += 1;
    const drafts = extractFromText(redactForStorage(m.content).text, conv, m.seq);
    for (const d of drafts) {
      const r = persist(d);
      if (r.created) {
        candidates += 1;
        if (r.conflicted) conflicts += 1;
      } else {
        skipped += 1;
      }
    }
  }
  return { scanned, candidates, conflicts, skipped };
}

/**
 * 扫描增量会话（自上次 cursor 之后更新的），提炼候选。
 * 传 convKey 可只反思单个会话。
 */
export function reflect(opts?: { convKey?: string; project?: string; limit?: number }): ReflectSummary {
  const t0 = Date.now();
  const since = getMeta('lastReflect');
  const revision = (row: { updated_at: number | null; message_count: number; project_dir: string | null }) =>
    JSON.stringify([row.updated_at, row.message_count, row.project_dir]);
  const marker = (key: string) => `reflect:conversation:${key}`;
  const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 200);
  const convs = [];
  if (opts?.convKey) {
    const { conv } = getConversation(opts.convKey);
    if (conv) convs.push(conv);
  } else {
    for (let offset = 0; convs.length < limit; offset += 100) {
      const page = listConversations({ project: opts?.project, limit: 100, offset });
      for (const row of page) {
        if (getMeta(marker(row.conv_key)) === revision(row)) continue;
        convs.push(row);
        if (convs.length >= limit) break;
      }
      if (page.length < 100) break;
    }
  }

  let scannedConversations = 0;
  let scannedMessages = 0;
  let candidates = 0;
  let conflicts = 0;
  let skipped = 0;

  for (const c of convs) {
    scannedConversations += 1;
    const r = reflectOne(c.conv_key);
    scannedMessages += r.scanned;
    candidates += r.candidates;
    conflicts += r.conflicts;
    skipped += r.skipped;
    setMeta(marker(c.conv_key), revision(c));
  }

  const nowIso = new Date().toISOString();
  setMeta('lastReflect', nowIso);

  return {
    scannedConversations,
    scannedMessages,
    candidates,
    conflicts,
    skipped,
    elapsedMs: Date.now() - t0,
    since,
  };
}
