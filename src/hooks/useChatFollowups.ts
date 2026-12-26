import { useCallback, useEffect, useRef, useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { v4 as uuidv4 } from 'uuid';
import type { ChatFollowup, FollowupSnapshot } from '../../shared/chat-followups';
import { api } from '../api';
import { useTranslation } from '../i18n';

type Action = { action: 'add'; message: string; id: string; legacy?: boolean }
  | ({ action: 'edit' | 'remove' } & ChatFollowup)
  | { action: 'pause' | 'resume' };
const empty: FollowupSnapshot = { items: [] };

export function useChatFollowups(
  sessionId: string | undefined,
  running: boolean,
  onUpdate: (snapshot: FollowupSnapshot) => void,
) {
  const { locale } = useTranslation();
  const [value, setValue] = useState<{ owner: string; queue: FollowupSnapshot }>();
  const queue = sessionId && value?.owner === sessionId ? value.queue : empty;
  const endpoint = sessionId && `/api/sessions/${encodeURIComponent(sessionId)}/followups`;
  const latest = useRef(0);
  const live = useRef({ sessionId, onUpdate });
  live.current = { sessionId, onUpdate };
  const fallback = locale === 'en' ? 'Could not update the queue' : '无法更新待发送队列';

  const request = useCallback(async (action?: Action) => {
    if (!endpoint || !sessionId) return false;
    const ticket = ++latest.current;
    try {
      const response = action ? await api.post(endpoint, {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
      }) : await api.get(endpoint, { cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data?.items)) throw new Error(data?.error || fallback);
      if (live.current.sessionId === sessionId && ticket === latest.current) {
        setValue({ owner: sessionId, queue: data });
        live.current.onUpdate(data);
      }
      return true;
    } catch (error) {
      if (action) MessagePlugin.error((error as Error).message || fallback);
      return false;
    }
  }, [endpoint, sessionId, fallback]);
  const mutate = useCallback(async (action: Action) => {
    const ok = await request(action);
    if (!ok) void request();
    return ok;
  }, [request]);

  // Old one-message drafts were never automatic. Preserve that intent when upgrading.
  useEffect(() => {
    if (!sessionId) return;
    const key = `clab.queuedGuidance.${sessionId}`;
    try {
      const message = localStorage.getItem(key);
      if (!message?.trim()) return;
      const id = localStorage.getItem(key + '.id') || uuidv4();
      localStorage.setItem(key + '.id', id);
      void mutate({ action: 'add', id, message, legacy: true }).then(ok => {
        if (ok && localStorage.getItem(key) === message) {
          localStorage.removeItem(key);
          localStorage.removeItem(key + '.id');
        }
      });
    } catch { /* Storage may be disabled in the browser. */ }
  }, [sessionId, mutate]);
  useEffect(() => {
    if (!sessionId) return;
    const refresh = () => { void request(); };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { window.removeEventListener('focus', refresh); latest.current++; };
  }, [request, sessionId, running]);
  // Ordinary responses are already streamed. Poll only while handing over to a queued turn.
  useEffect(() => {
    if (running || !sessionId || (!queue.dispatching && (!queue.items.length || queue.paused))) return;
    // Delivery is server-owned. A hidden window needs no hand-off polling.
    const timer = window.setInterval(() => { if (!document.hidden) void request(); }, 500);
    return () => window.clearInterval(timer);
  }, [sessionId, queue, running, request]);
  return { queue, mutate, refresh: request };
}

export type ChatFollowups = ReturnType<typeof useChatFollowups>;
