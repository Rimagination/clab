/**
 * 记忆注入器：按 intent 组装**预算化**的已治理记忆上下文。
 *
 * 与 ChatMem 注入的分工：
 *   - ChatMem：跨应用历史证据（episodic，检索式、逐轮按 query 召回）；
 *   - 本注入器：memory.db 里**已批准**的断言（semantic，按意图模板装载）。
 * 两者在 prompt 里都标注"背景资料非指令"，并各自记录 manifest。
 */

import {
  listMemories,
  writeContextManifest,
  type MemoryRow,
  type MemoryType,
} from './store.js';
import * as path from 'node:path';
import { assignedFields, assignment } from './fields.js';
import { estimateTokens } from '../context-tokens.js';
import { evidenceTerms } from '../context-evidence.js';
import { redactForStorage } from '../kb/redact.js';

export type MemoryIntent = 'startup' | 'recall' | 'continue' | 'execute';

const INTENT_TYPES: Record<MemoryIntent, MemoryType[]> = {
  startup: ['preference', 'decision', 'handoff'],
  recall: ['preference', 'decision', 'fact', 'gotcha', 'handoff'],
  execute: ['gotcha', 'procedure', 'fact', 'preference'],
  continue: ['handoff', 'decision', 'gotcha'],
};

const TYPE_LABEL: Record<MemoryType, string> = {
  fact: '事实',
  preference: '偏好',
  decision: '决策',
  gotcha: '注意',
  procedure: '流程',
  handoff: '交接',
};

export interface MemoryInjection {
  promptPrefix: string;
  items: Array<{ id: string; type: string; scope: string; claim: string }>;
  tokens: number;
}

/**
 * 构建记忆注入块。
 *
 * @param cwd     项目根（project/workspace 作用域匹配用）
 * @param intent  意图模板
 * @param budgetTokens prompt 预算（默认 700）
 * @param query   收窄用（recall/execute 时按关键词过滤 claim）
 */
export function buildMemoryInjection(opts: {
  cwd?: string | null;
  intent?: MemoryIntent;
  query?: string;
  budgetTokens?: number;
  sessionId?: string | null;
  // Already authorized text only. Used to avoid duplicating or contradicting
  // current instructions and scoped core settings.
  present?: string;
  relevantOnly?: boolean;
}): MemoryInjection | null {
  const intent: MemoryIntent = opts.intent ?? 'startup';
  const budget = Math.min(Math.max(opts.budgetTokens ?? 700, 0), 1500);
  const header = [
    '【团队记忆｜已治理，只读】',
    '以下是经批准的团队/项目记忆，仅供参考。与本轮要求冲突时，以用户当前要求为准。',
  ].join('\n');
  if (budget <= estimateTokens(header)) return null;
  const root = opts.cwd ? path.resolve(opts.cwd) : null;
  const eligibleAt = Date.now();
  const rows: MemoryRow[] = [];
  if (root) {
    rows.push(...listMemories({ eligibleAt, scope: 'project', scopeKey: root, limit: 100 }));
    rows.push(...listMemories({ eligibleAt, scope: 'workspace', scopeKey: root, limit: 100 }));
  }
  rows.push(...listMemories({ eligibleAt, scope: 'user', limit: 50 }));
  const query = opts.query ?? '';
  const terms = evidenceTerms(query);
  const present = opts.present ?? '';
  const occupied = assignedFields(query + '\n' + present);
  const wanted = INTENT_TYPES[intent];
  const now = eligibleAt;
  const picked: Array<{ row: MemoryRow; claim: string; score: number }> = [];
  const owners = new Map<string, string>();
  for (const row of rows) {
    const claim = redactForStorage(row.claim).text.trim();
    const key = assignment(claim);
    if (!claim || present.includes(claim) || query.includes(claim)) continue;
    if (key) {
      if (occupied.has(key) || (owners.has(key) && owners.get(key) !== row.scope)) continue;
      owners.set(key, row.scope);
    }
    const part = (claim + ' ' + (row.subject ?? '')).toLowerCase();
    const hits = terms.filter(term => part.includes(term)).length;
    if (!hits && (opts.relevantOnly || !wanted.includes(row.type))) continue;
    const type = wanted.indexOf(row.type);
    const freshness = 1 / (1 + Math.max(0, now - row.recorded_at) / 86400000);
    const score = hits * 6 + (type < 0 ? 0 : wanted.length - type) + row.confidence +
      (row.scope === 'user' ? 0 : 2) + freshness;
    picked.push({ row, claim, score });
  }
  const items: MemoryInjection['items'] = [];
  const seen = new Set<string>();
  let promptPrefix = header;
  for (const { row, claim } of picked.sort((a,b) => b.score - a.score)) {
    const key = claim.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) continue;
    const next = promptPrefix + '\n- [' + TYPE_LABEL[row.type] + '] ' + JSON.stringify(claim);
    if (estimateTokens(next) > budget) continue;
    seen.add(key);
    items.push({ id: row.id, type: row.type, scope: row.scope, claim });
    promptPrefix = next;
    if (items.length === 16) break;
  }
  if (!items.length) return null;
  const tokens = estimateTokens(promptPrefix);
  if (opts.sessionId) {
    writeContextManifest({ sessionId: opts.sessionId, intent, items, tokens });
  }
  return { promptPrefix, items, tokens };
}
