import { randomUUID } from 'node:crypto';
import type { KbCitationRef } from '../../shared/blocks.js';
import { buildScopeWhere, resolveScopeContext, type KbScope } from '../kb/search.js';
import { getKbDb, getScopePolicy } from '../kb/store.js';
import { listKnowledgeSources } from './source-index.js';

// A draft carries opaque handles, never client-supplied excerpts or file paths.
// Resolving a handle reuses the snapshot returned by that explicit search.
const receipts = new Map<string, { sessionId: string; ref: KbCitationRef; historyScope?: KbScope }>();
export function issueKnowledgePick(sessionId: string, ref: KbCitationRef, historyScope?: KbScope) {
  if (receipts.size >= 8192) receipts.delete(receipts.keys().next().value!);
  const token = randomUUID();
  receipts.set(token, { sessionId, ref, historyScope });
  return token;
}

export function knowledgePick(sessionId: string, token: string) {
  const entry = receipts.get(token);
  return entry?.sessionId === sessionId ? entry : undefined;
}

export function selectedKnowledgeRefs(sessionId: unknown, tokens: unknown): KbCitationRef[] | undefined {
  if (tokens === undefined || Array.isArray(tokens) && !tokens.length) return;
  if (!Array.isArray(tokens) || tokens.length > 8 || typeof sessionId !== 'string' || !sessionId) {
    throw new Error('每轮最多可带入 8 段本次会话选择的资料。');
  }
  const refs = new Map<string, KbCitationRef>();
  const entries = tokens.map(token => {
    const entry = typeof token === 'string' && knowledgePick(sessionId, token);
    if (!entry) throw new Error('所选资料已失效，请从当前会话重新检索并勾选。');
    return entry;
  });
  const sources = entries.some(e => e.ref.sourceId) ? new Map(listKnowledgeSources().map(s => [s.id, s])) : undefined;
  for (const { ref, historyScope } of entries) {
    if (ref.sourceId && !sources?.has(ref.sourceId)) throw new Error('所选资料源已解除绑定。');
    if (ref.sourceId && sources?.get(ref.sourceId)?.paused) throw new Error('所选资料源已暂停检索。');
    if (historyScope) {
      const scope = buildScopeWhere(historyScope, resolveScopeContext(sessionId), getScopePolicy());
      const available = getKbDb().prepare(`SELECT 1 FROM kb_chunks c LEFT JOIN kb_sessions s ON s.session_id=c.session_id
        WHERE c.id=? AND c.is_excluded=0 AND COALESCE(s.index_enabled,1)=1 AND (${scope.sql})`)
        .get(ref.citationId, ...scope.params);
      if (!available) throw new Error('所选会话片段已移除或访问范围已更改，请重新检索。');
    }
    refs.set(ref.citationId, ref);
  }
  return [...refs.values()];
}
