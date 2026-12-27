import { useSyncExternalStore } from 'react';
import { indexKnowledgeSource, isSourceIndexing } from './kbApi';
import type { KnowledgeBinding } from './types';

// Keep work alive when the settings panel closes. Each item still uses the
// normal source endpoint and its in-flight deduplication and refresh event.
type Batch = { pending: string[]; completed: string[]; failed: string[]; errors: Record<string, string> };
let batch: Batch = { pending: [], completed: [], failed: [], errors: {} };
const listeners = new Set<() => void>();

function publish(next: Batch) {
  batch = next;
  listeners.forEach(notify => notify());
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
export function useFeishuIndexBatch() {
  return useSyncExternalStore(subscribe, () => batch);
}

export function needsFeishuIndex(source: KnowledgeBinding) {
  return source.kind === 'feishu' && !source.paused && !source.indexedAt &&
    !source.indexing && !isSourceIndexing(source.id);
}

export function dismissFeishuBatch() {
  if (!batch.pending.length) publish({ pending: [], completed: [], failed: [], errors: {} });
}

export async function indexFeishuDocuments(sources: KnowledgeBinding[]) {
  const ids = sources.filter(needsFeishuIndex).map(source => source.id);
  if (!ids.length) return;
  const running = batch.pending.length > 0;
  const pending = [...new Set([...batch.pending, ...ids])];
  publish(running ? { ...batch, pending } : { pending, completed: [], failed: [], errors: {} });
  if (running) return;

  // One CLI read at a time, including new selections queued during the run.
  while (batch.pending.length) {
    const id = batch.pending[0];
    try {
      await indexKnowledgeSource(id);
      publish({ ...batch, pending: batch.pending.slice(1), completed: [...batch.completed, id] });
    } catch (e) {
      publish({ ...batch, pending: batch.pending.slice(1), failed: [...batch.failed, id],
        errors: { ...batch.errors, [id]: e instanceof Error ? e.message : '' } });
    }
  }
}
