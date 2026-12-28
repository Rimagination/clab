import { useMemo, useSyncExternalStore } from 'react';
import { draftChanged, readDraftItem, writeDraftItem } from '../draftStorage';

// Only the last dismissed reply per conversation is relevant. Never persist
// the prompt, diagnostic, credentials or model output in this preference.
const key = 'clab.skippedFailures.v1';
function parse(raw: string | null): Record<string, string> {
  try {
    const value = JSON.parse(raw || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Private windows can still dismiss a failure for this visit. */ }
  return {};
}

let fallback: string | null = null;
function snapshot() {
  try { return fallback ?? readDraftItem(key); } catch { return fallback; }
}
function subscribe(listener: () => void) {
  const update = (event: Event) => {
    if (event instanceof StorageEvent ? !event.key || event.key === key : (event as CustomEvent).detail === key) listener();
  };
  window.addEventListener('storage', update);
  window.addEventListener(draftChanged, update);
  return () => {
    window.removeEventListener('storage', update);
    window.removeEventListener(draftChanged, update);
  };
}
export function useSkippedFailures() {
  const value = useSyncExternalStore(subscribe, snapshot);
  return useMemo(() => parse(value), [value]);
}
export function setFailureSkipped(session: string, reply: string, skip: boolean) {
  const current = parse(snapshot());
  if (!session || !reply || (!skip && current[session] !== reply)) return;
  if (skip) current[session] = reply;
  else delete current[session];
  const next = JSON.stringify(current);
  try { writeDraftItem(key, next); fallback = null; } catch { fallback = next; }
  window.dispatchEvent(new CustomEvent(draftChanged, { detail: key }));
}
