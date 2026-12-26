import { useCallback, useEffect, useRef, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { api } from './api';
import { v4 as uuidv4 } from 'uuid';
import type { Session } from './types';
import { isManuallyUnread } from './sessionFlags';
import { refKey, type OrganizerRequest, type OrganizerStatus } from '../shared/session-organizer';

const base = '/api/session-organizer';
export async function organizerRequest<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const options = { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal, cache: 'no-store' as const };
  const response = await (body === undefined ? api.get(base + path, options)
    : path === '/rules' ? api.put(base + path, options) : api.post(base + path, options));
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'HTTP ' + response.status);
  return data;
}

const visitedWorkspaces = new Set<string>();
export function keepWorkspaceOpen(id: string) {
  if (!visitedWorkspaces.has(id)) {
    visitedWorkspaces.add(id);
    refreshOrganizer();
  }
}
const listeners = new Set<() => void>();
function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}
let snapshot: OrganizerStatus | null = null;
export const useOrganizer = () => useSyncExternalStore(subscribe, () => snapshot);
export const refreshOrganizer = () => window.dispatchEvent(new Event('clab:organizer-refresh'));
export const openOrganizer = (session?: string, section?: string, archived?: boolean) =>
  window.dispatchEvent(new CustomEvent('clab:organize', { detail: { session, section, archived } }));

let serial = 0;
export async function organize(request: OrganizerRequest) {
  const value = await organizerRequest<OrganizerStatus>('/action', request);
  serial++;
  window.dispatchEvent(new CustomEvent('clab:organizer-result', { detail: value }));
}

export function useOrganizerSync(current: string | null, sessions: Session[], setSessions: Dispatch<SetStateAction<Session[]>>,
  hasDraft: (session: Session) => boolean) {
  const input = useRef({ current, sessions, hasDraft });
  input.current = { current, sessions, hasDraft };
  const client = useRef<string>('');
  const accept = useCallback((data: OrganizerStatus) => {
    if (!Array.isArray(data?.items) || !Array.isArray(data.remote) || !Array.isArray(data.changes)) return;
    const changes = new Map(data.changes.map(change => [change.id, change]));
    if (changes.size) setSessions(previous => {
      let dirty = false;
      const next = previous.map(s => {
        const row = !s.isLocal && changes.get(s.id);
        if (!row) return s;
        const patch = { sidebarSection: row.sidebarSection || undefined, archivedAt: row.archivedAt || undefined,
          cwd: row.cwd || undefined, projectId: row.projectId || undefined };
        if (s.sidebarSection === patch.sidebarSection && s.archivedAt === patch.archivedAt &&
          s.cwd === patch.cwd && s.projectId === patch.projectId) return s;
        dirty = true;
        return { ...s, ...patch };
      });
      return dirty ? next : previous;
    });
    const next = { ...data, changes: [] };
    if (JSON.stringify(snapshot) === JSON.stringify(next)) return;
    snapshot = next;
    for (const fn of listeners) fn();
  }, [setSessions]);
  useEffect(() => {
    client.current ||= uuidv4();
    let timer: ReturnType<typeof setTimeout>;
    let pending: AbortController | undefined;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('clab:organizer') : null;
    const sync = async () => {
      clearTimeout(timer);
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      const version = ++serial;
      const ids = new Set(visitedWorkspaces);
      const { current, sessions, hasDraft } = input.current;
      if (current) ids.add(current);
      for (const session of sessions) {
        if (isManuallyUnread(session.id) || hasDraft(session)) ids.add(session.id);
      }
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key?.startsWith('clab.conversationDraft.') && localStorage.getItem(key)?.trim()) ids.add(key.slice('clab.conversationDraft.'.length));
        }
      } catch { /* In-memory drafts are still protected. */ }
      try {
        const data = await organizerRequest<OrganizerStatus>('/sync',
          { client: client.current, ids: [...ids], previous: snapshot?.revision }, signal);
        if (serial === version && !signal.aborted) accept(data);
      } catch { /* Old servers and temporary disconnects leave the standard list usable. */ }
      if (!signal.aborted) {
        const next = snapshot?.items.reduce((time, item) => Math.min(time, item.due ?? Infinity), Infinity) ?? Infinity;
        timer = setTimeout(sync, Math.max(1000, Math.min(30_000, next - Date.now() + 50)));
      }
    };
    const publish = (event: Event) => {
      accept((event as CustomEvent<OrganizerStatus>).detail);
      channel?.postMessage('refresh');
      void sync();
    };
    if (channel) channel.onmessage = sync;
    window.addEventListener('clab:organizer-refresh', sync);
    window.addEventListener('clab:organizer-result', publish);
    window.addEventListener('focus', sync);
    void sync();
    return () => {
      pending?.abort(); clearTimeout(timer); channel?.close();
      window.removeEventListener('clab:organizer-refresh', sync);
      window.removeEventListener('clab:organizer-result', publish);
      window.removeEventListener('focus', sync);
    };
  }, [accept, current]);
}

export function remoteSections(status: OrganizerStatus | null) {
  return new Map(status?.remote.map(row => [refKey(row), row.section]));
}

