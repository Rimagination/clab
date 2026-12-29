import { createHash } from 'node:crypto';
import { getRagConfig } from './rag/store.js';
import { embedRemote, rerankRemote } from './rag/remote.js';
import { cosineSimilarity, isVectorLayerEnabled } from './kb/embedding.js';
import { visibleText, isFailedAssistantRow, type HistorySourceRow } from './history.js';
import { withoutAttachmentPaths } from './handoff-attachments.js';
import { assessEvidence, planRetrieval } from './context-retrieval.js';
import { requestsRecall } from './context-policy.js';
import { estimateTokens } from './context-tokens.js';
import { evidenceTerms } from './context-evidence.js';

export type SemanticMatch = { rank: number; focus: number };
export type SemanticMatches = ReadonlyMap<string, SemanticMatch>;

function onDevice(base: string) {
  try {
    const url = new URL(base);
    return ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) &&
      ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

interface RetrievalInput<T> {
  sessionId: string;
  query: string;
  signal?: AbortSignal;
  budget: number;
  rows?: () => HistorySourceRow[];
  stateFacts?: readonly string[];
  prepare: (semantic?: SemanticMatches, taskCovered?: boolean) => { value: T; evidence: string[]; pairedBudget?: number };
}

// Close the loop on the actual budgeted output, not a pre-truncation score.
// Repacking never repeats knowledge access, memory writes or task scheduling.
export async function routeSessionRetrieval<T>(input: RetrievalInput<T>) {
  const { rows, query, budget, signal, stateFacts } = input;
  if (!rows || budget < 96 || signal?.aborted || !requestsRecall(query)) {
    return { value: input.prepare().value, route: 'skip' };
  }
  const plan = planRetrieval(query);
  const taskCovered = plan.route === 'task' && !!stateFacts?.length &&
    assessEvidence(plan, stateFacts).reason === 'complete';
  const local = input.prepare(undefined, taskCovered);
  const initial = assessEvidence(plan, local.evidence);
  const result = { value: local.value, route: plan.route, reason: initial.reason, semantic: false };
  // Never substitute a similar record, turn or identifier for an exact lookup.
  if (plan.round || plan.exact.length || plan.route === 'records' || initial.reason === 'complete' ||
      !plan.goals.length || (local.pairedBudget ?? budget) < 96) return result;
  const gaps = new Set(initial.missing.flatMap(g => [g.subject, ...g.field]).filter(Boolean));
  const semantic = await matchSession(input.sessionId, rows, query, signal, local.pairedBudget, [...gaps]);
  if (!semantic || signal?.aborted) return result;
  const enriched = input.prepare(semantic);
  const after = assessEvidence(plan, enriched.evidence);
  // A similarity hit may add a paraphrase with no shared vocabulary. It
  // must never evict a known answer or hide an unresolved disagreement.
  if ([...initial.covered].some(k => !after.covered.has(k)) ||
      [...initial.values].some(value => !after.values.has(value))) return result;
  return { value: enriched.value, route: plan.route, reason: after.reason, semantic: true };
}

// Process-local vectors only. Never enumerate a previous session's candidates.
// Recompute the keys from today's allowed input, even on a warm cache.
const vectors = new Map<string, Float32Array>();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

interface Passage { id: string; text: string; focus: number; lexical: number }
function shortlist(rows: HistorySourceRow[], question: string, gaps: string[]) {
  // Gap terms steer the in-memory shortlist only. The provider receives
  // the original redacted question, never constructed private context.
  const terms = [...new Set([...gaps, ...evidenceTerms(question)])];
  const unique = new Map<string, Passage>();
  const weights = new Map(terms.map(t => [t, gaps.includes(t) ? 3 : 1]));
  for (const row of withoutAttachmentPaths(rows)) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    if (row.role === 'assistant' && isFailedAssistantRow(row)) continue;
    const body = visibleText(row);
    if (body.length < 4) continue;
    const offsets = new Set([0, Math.max(0, body.length - 480)]);
    if (body.length > 960) offsets.add(Math.floor((body.length - 480) / 2));
    const lower = body.toLowerCase();
    if (body.length > 480) {
      for (const term of terms) {
        const at = lower.indexOf(term);
        if (at >= 0) { offsets.add(Math.max(0, at - 120)); break; }
      }
    }
    for (const start of offsets) {
      const text = body.slice(start, start + 480);
      const part = text.toLowerCase();
      const lexical = terms.reduce((sum, t) => sum + (part.includes(t) ? weights.get(t)! : 0), 0);
      unique.set(text, { id: row.id, text, focus: start + Math.floor(text.length / 2), lexical });
    }
  }
  const all = [...unique.values()];
  if (all.length <= 32) return all;
  // Reserve half the pool for passages that share no query vocabulary.
  const selected = new Set([...all].sort((a,b) => b.lexical - a.lexical).slice(0, 12));
  for (let i = 0; i < 16; i++) selected.add(all[Math.round(i * (all.length - 1) / 15)]);
  return [...new Set([...selected, ...all.slice(-12)])].slice(0, 32);
}

/** Only the existing, enabled loopback RAG provider can see these redacted
 * passages. A redirect, timeout or unavailable model leaves normal recall intact. */
export async function matchSession(sessionId: string, source: HistorySourceRow[] | (() => HistorySourceRow[]), request: string,
  signal?: AbortSignal, pairedBudget?: number, gaps: string[] = []): Promise<SemanticMatches | undefined> {
  if (signal?.aborted || !isVectorLayerEnabled() ||
      process.env.CLAB_CONTEXT_SEMANTIC === 'off' || !requestsRecall(request) || /第\s*\d+\s*轮/.test(request)) return;
  try {
    const { embedding, rerank } = getRagConfig();
    if (!embedding.enabled || !onDevice(embedding.baseUrl)) return;
    const rows = typeof source === 'function' ? source() : source;
    if (!rows.length) return;
    // An unabridged HTTP history already contains every eligible source.
    if (pairedBudget !== undefined) {
      let room = pairedBudget;
      for (const row of rows) {
        room -= estimateTokens(visibleText(row)) + 5;
        if (room < 0) break;
      }
      if (room >= 0) return;
    }
    const [question] = withoutAttachmentPaths([{ id: '', role: 'user', content: request }]);
    const query = visibleText(question).slice(0, 1000);
    if (!query.trim()) return;
    const docs = shortlist(rows, query, gaps);
    if (!docs.length) return;
    const deadline = AbortSignal.timeout(1800);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const namespace = JSON.stringify([sessionId, embedding.baseUrl, embedding.model, embedding.dimensions]);
    const keys = [query, ...docs.map(d => d.text)].map(s => hash(namespace + '\0' + s));
    const missing = new Map<string, string>();
    const ready = new Map<string, Float32Array>();
    for (const [i, key] of keys.entries()) {
      const stored = vectors.get(key);
      if (stored) ready.set(key, stored);
      else missing.set(key, i ? docs[i - 1].text : query);
    }
    const entries = [...missing];
    const size = Math.max(1, embedding.batchSize);
    for (let start = 0; start < entries.length; start += size) {
      const batch = entries.slice(start, start + size);
      const result = await embedRemote(batch.map(([, text]) => text), embedding, stop);
      if (result.dimensions > 8192 || (embedding.dimensions && result.dimensions !== embedding.dimensions)) return;
      for (const [i, vector] of result.vectors.entries()) {
        if (!vector.every(Number.isFinite) || !vector.some(x => x !== 0)) return;
        ready.set(batch[i][0], vector);
      }
    }
    const q = ready.get(keys[0])!;
    if ([...ready.values()].some(v => v.length !== q.length)) return;
    for (const [key, vec] of ready) {
      if (vectors.size >= 512) vectors.delete(vectors.keys().next().value!);
      vectors.set(key, vec);
    }
    const ranked = docs.map((d, i) => ({ ...d, score: cosineSimilarity(q, ready.get(keys[i + 1])!) }))
      .filter(d => d.score >= 0.48).sort((a, b) => b.score - a.score)
      .slice(0, Math.min(12, rerank.enabled ? rerank.topN : 12));
    if (ranked.length > 1 && rerank.enabled && onDevice(rerank.baseUrl)) {
      try {
        const result = await rerankRemote(query, ranked.map(d => d.text), rerank, stop);
        const byIndex = new Map(result.scores.map(s => [s.index, s.score]));
        if (byIndex.size === ranked.length) {
          ranked.forEach((d,i) => { d.score = byIndex.get(i)!; });
          ranked.sort((a,b) => b.score - a.score);
        }
      } catch { /* Keep independent vector ranking. */ }
    }
    if (signal?.aborted) return;
    const matches = new Map<string, SemanticMatch>();
    for (const d of ranked) {
      if (!matches.has(d.id)) matches.set(d.id, { rank: matches.size + 1, focus: d.focus });
      if (matches.size === 5) break;
    }
    return matches.size ? matches : undefined;
  } catch { return; }
}
