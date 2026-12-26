/**
 * 统一知识查询网关（P0）。
 *
 * 管理面负责「写」和「发布」，这里只负责「读」：
 *   · 论文证据（library.db，已发布 revision）
 *   · 会话知识库（kb.sqlite，按 scope 收口）
 *   · 已激活的项目/用户记忆（memory.db，只读 active）
 *
 * Agent 应该只看到这一层，而不是直接摸各个 store。管理动作
 * （import / approve / rebuild / policy）不在这里暴露。
 */

import { searchEvidence, type EvidenceSearchResult } from '../library/evidence.js';
import { searchEvidenceAtRevision } from './revisions.js';
import { getPaperRevision, searchLibrary } from '../library/store.js';
import { searchKnowledge, type KbScope } from '../kb/search.js';
import { listMemories } from '../memstore/store.js';
import * as chatDb from '../db.js';
import { matchesConversationProject } from '../../shared/conversation-agent.js';

export type KnowledgeScope = 'all' | 'paper' | 'session' | 'memory';

export interface KnowledgeHit {
  source: 'paper' | 'session' | 'memory';
  id: string;
  title: string | null;
  text: string;
  snippet: string;
  citation: string;
  score: number | null;
  metadata: Record<string, unknown>;
}

export interface KnowledgeQueryResult {
  query: string;
  scope: KnowledgeScope;
  /** 论文库发布 revision；0 = 尚未发布 */
  revision: number;
  generatedAt: string;
  timings: { paperMs: number; sessionMs: number; memoryMs: number; totalMs: number };
  counts: { paper: number; session: number; memory: number; total: number };
  warnings: string[];
  hits: KnowledgeHit[];
}

function clip(text: string, max: number): string {
  const chars = Array.from(String(text ?? '').trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`;
}

function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text: string): Set<string> {
  const chars = Array.from(normalizeForMatch(text));
  const out = new Set<string>();
  if (chars.length < 2) {
    if (chars.length === 1) out.add(chars[0]!);
    return out;
  }
  for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i]! + chars[i + 1]!);
  return out;
}

function coverage(query: string, text: string): number {
  const q = bigrams(query);
  if (q.size === 0) return 0;
  const target = normalizeForMatch(text);
  let hit = 0;
  for (const gram of q) if (target.includes(gram)) hit += 1;
  return hit / q.size;
}

function paperHits(result: EvidenceSearchResult, limit: number): KnowledgeHit[] {
  return result.hits.slice(0, limit).map(hit => ({
    source: 'paper' as const,
    id: hit.span_id,
    title: hit.paper_title,
    text: clip(hit.text, 1200),
    snippet: hit.snippet,
    citation: `${hit.paper_title ?? hit.paper_id}${hit.year ? ` (${hit.year})` : ''}${
      hit.section ? `：${hit.section}` : ''
    }`,
    score: Number(hit.score.toFixed(4)),
    metadata: {
      paper_id: hit.paper_id,
      section: hit.section,
      anchor: hit.anchor,
      year: hit.year,
      doi: hit.doi,
      span_id: hit.span_id,
      revision: result.revision,
      citations: hit.citations.map(c => ({
        marker: c.marker,
        char_start: c.char_start,
        char_end: c.char_end,
        references: c.references.map(r => ({
          raw: r.raw,
          year: r.year,
          doi: r.doi,
          match_status: r.match_status,
          matched_paper_id: r.matched_paper_id,
        })),
      })),
    },
  }));
}

export async function queryKnowledge(opts: {
  query: string;
  sessionId?: string | null;
  scope?: KnowledgeScope;
  limit?: number;
  kbScope?: KbScope;
  /** 论文库历史 revision；不传 = 当前发布版本 */
  revision?: number;
  includeArchive?: boolean;
  agent?: string;
  project?: string;
}): Promise<KnowledgeQueryResult> {
  const started = Date.now();
  const query = String(opts.query ?? '').trim();
  const scope = opts.scope ?? 'all';
  const limit = Math.min(Math.max(opts.limit ?? 8, 1), 20);
  const warnings: string[] = [];
  const hits: KnowledgeHit[] = [];
  let revision = getPaperRevision();
  let paperMs = 0;
  let sessionMs = 0;
  let memoryMs = 0;
  let paperCount = 0;
  let sessionCount = 0;
  let memoryCount = 0;

  if (!query) {
    return {
      query,
      scope,
      revision,
      generatedAt: new Date().toISOString(),
      timings: { paperMs: 0, sessionMs: 0, memoryMs: 0, totalMs: 0 },
      counts: { paper: 0, session: 0, memory: 0, total: 0 },
      warnings: ['query 不能为空'],
      hits: [],
    };
  }

  if (scope === 'all' || scope === 'paper') {
    const t0 = Date.now();
    try {
      const result =
        typeof opts.revision === 'number' && opts.revision > 0
          ? await searchEvidenceAtRevision(query, opts.revision, limit)
          : await searchEvidence(query, { limit });
      revision = result.revision;
      if (typeof opts.revision === 'number' && opts.revision > 0 && revision !== getPaperRevision()) {
        warnings.push(`历史 revision ${revision} 只冻结论文库；会话/记忆为当前状态。`);
      }
      const mapped = paperHits(result, limit);
      hits.push(...mapped);
      paperCount = mapped.length;
      if (result.warning) warnings.push(result.warning);
    } catch (err) {
      warnings.push(`论文证据检索失败：${(err as Error).message}`);
    }
    paperMs = Date.now() - t0;
  }

  if ((scope === 'all' || scope === 'session') && opts.sessionId) {
    const t0 = Date.now();
    try {
      const result = searchKnowledge({
        sessionId: opts.sessionId,
        query,
        scope: opts.kbScope ?? 'workspace',
        topK: limit,
        maxTokens: 1600,
      });
      const mapped = result.hits.slice(0, limit).map(hit => {
        const title = chatDb.getSession(hit.sessionId)?.title || hit.sessionId;
        return {
          source: 'session' as const,
          id: hit.citationId,
          title,
          text: clip(hit.snippet || hit.summary, 800),
          snippet: clip(hit.snippet || hit.summary, 400),
          citation: `${title}${hit.timeEnd ? ` ${new Date(hit.timeEnd).toLocaleDateString()}` : ''}`,
          score: null,
          metadata: {
            session_id: hit.sessionId,
            role: hit.role,
            agent_id: hit.authorAgentId ?? hit.agentId,
            message_ids: hit.messageIds,
          },
        };
      });
      hits.push(...mapped);
      sessionCount = mapped.length;
    } catch (err) {
      warnings.push(`会话知识库检索失败：${(err as Error).message}`);
    }
    sessionMs = Date.now() - t0;
  } else if ((scope === 'all' || scope === 'session') && !opts.includeArchive) {
    warnings.push('未提供 sessionId，跳过会话知识库检索');
  }

  if ((scope === 'all' || scope === 'session') && opts.includeArchive) {
    const t0 = Date.now();
    try {
      const matching = searchLibrary(query, limit, { project: opts.project || (opts.sessionId ? chatDb.getSession(opts.sessionId)?.cwd ?? undefined : undefined), agent: opts.agent, external: !!opts.sessionId });
      for (const row of matching) hits.push({
        source: 'session', id: `archive:${row.conv_key}`, title: row.title, text: clip(row.snippet, 800), snippet: clip(row.snippet, 400),
        citation: row.title || row.conv_key, score: null,
        metadata: { conversation_key: row.conv_key, project_dir: row.project_dir, agent_id: row.agent },
      });
      sessionCount += matching.length;
    } catch (err) {
      warnings.push(`本机会话检索失败：${(err as Error).message}`);
    }
    sessionMs += Date.now() - t0;
  }

  if (scope === 'all' || scope === 'memory') {
    const t0 = Date.now();
    try {
      const memories = listMemories({ status: 'active', limit: 300 }).filter(memory =>
        !opts.project || memory.scope === 'user' || matchesConversationProject(opts.project, memory.scope_key));
      const scored = memories
        .map(memory => ({ memory, score: coverage(query, memory.claim) }))
        .filter(item => item.score >= 0.15)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
      const mapped = scored.map(({ memory, score }) => ({
        source: 'memory' as const,
        id: memory.id,
        title: memory.subject || memory.type,
        text: clip(memory.claim, 800),
        snippet: clip(memory.claim, 400),
        citation: `记忆：${memory.scope}${memory.scope_key ? `（${memory.scope_key}）` : ''}`,
        score: Number(score.toFixed(4)),
        metadata: {
          type: memory.type,
          scope: memory.scope,
          scope_key: memory.scope_key,
          confidence: memory.confidence,
          recorded_at: memory.recorded_at,
        },
      }));
      hits.push(...mapped);
      memoryCount = mapped.length;
    } catch (err) {
      warnings.push(`记忆检索失败：${(err as Error).message}`);
    }
    memoryMs = Date.now() - t0;
  }

  return {
    query,
    scope,
    revision,
    generatedAt: new Date().toISOString(),
    timings: { paperMs, sessionMs, memoryMs, totalMs: Date.now() - started },
    counts: {
      paper: paperCount,
      session: sessionCount,
      memory: memoryCount,
      total: paperCount + sessionCount + memoryCount,
    },
    warnings,
    hits,
  };
}
