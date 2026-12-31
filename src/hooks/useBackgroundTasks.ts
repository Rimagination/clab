/**
 * 后台任务轮询（A36）。
 *
 * 从 RunHub 获取所有仍在执行的轮次，供会话列表显示运行状态。
 *
 * ## 为什么是轮询而不是 SSE
 *
 * 这是**全局**状态，而 SSE 是「一轮一条流」—— 想用事件推，就得再开一条
 * 全局广播通道，还要处理它自己的断线重连。空闲时约 5 秒一次，
 * 发现活跃任务后约每秒更新一次阶段和 TPS。会话开始和结束时主动刷新。
 *
 * 页面不可见时跳过请求（`document.hidden`）：后台标签页每 5 秒打一次
 * 接口，在只有本地服务的场景下纯属浪费。
 *
 * ## 例外：用户主动停止之后不能等 5 秒
 *
 * 「晚 5 秒无所谓」只对**别的会话自己开始跑**成立。用户刚点完停止、马上
 * 切到另一个会话时，会话列表应及时移除已停止的运行状态。
 * 所以停止后由 `notifyRunsChanged()` 立刻补拉一次，不等轮询。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { PermissionMode, Session } from '../types';
import type { RunPermissionScope } from '../../shared/types';

export interface UnreadReply {
  sessionId: string;
  count: number;
  through: number;
  messageId: string;
  author: string | null;
  at: string;
  preview: string;
}

export interface BackgroundTask {
  messageId?: string;
  lastProgressAt?: number;
  completed?: number;
  pending?: number;
  failed?: number;
  approvals?: number;
  approvalSince?: number;
  liveTps?: number;
  runId: string;
  sessionId?: string;
  agentId?: string;
  activity?: 'approval' | 'thinking' | 'writing' | 'tool' | 'idle';
  startedAt: number;
  permissionMode?: PermissionMode;
  permissionScope?: RunPermissionScope;
}

// Informational only. A silent tool can still be running normally.
export const QUIET_MS = 60_000;
export function isQuietRun(run?: BackgroundTask): boolean {
  return !!run && Date.now() - (run.lastProgressAt ?? run.startedAt) >= QUIET_MS;
}

export function oldestProgress(runs: BackgroundTask[]) {
  return runs.reduce<BackgroundTask | undefined>((previous, run) =>
    !previous || (run.lastProgressAt ?? run.startedAt) < (previous.lastProgressAt ?? previous.startedAt)
      ? run : previous, undefined);
}

interface BackgroundActivity {
  sessionRevision?: string;
  runs: BackgroundTask[];
  unread: Map<string, UnreadReply>;
  researchSessionIds: string[];
  status: 'loading' | 'ready' | 'error';
}

const POLL_MS = 5000;
const NO_BACKGROUND_TASKS: BackgroundTask[] = [];

/** 停止一轮之后广播：让所有挂着本 hook 的地方立即重拉 */
const RUNS_CHANGED_EVENT = 'clab:runs-changed';

// Completion is a stream event, never inferred from a disappearing run.
export function notifyTurnFinished(sessionId: string) {
  window.dispatchEvent(new CustomEvent('clab:turn-finished', { detail: sessionId }));
}

export function useFinishedTurns() {
  const [finished, setFinished] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const timers = new Map<string, number>();
    const finish = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (!id || document.hidden) return;
      window.clearTimeout(timers.get(id));
      timers.set(id, window.setTimeout(() => {
        timers.delete(id);
        setFinished(new Set(timers.keys()));
      }, 2400));
      setFinished(new Set(timers.keys()));
    };
    window.addEventListener('clab:turn-finished', finish);
    return () => {
      window.removeEventListener('clab:turn-finished', finish);
      for (const timer of timers.values()) window.clearTimeout(timer);
    };
  }, []);
  return finished;
}

export function notifyRunsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(RUNS_CHANGED_EVENT));
}

export function useBackgroundActivity(includeResearch = false, sidebar = false) {
  const [activity, setActivity] = useState<BackgroundActivity>({
    runs: [], unread: new Map(), researchSessionIds: [], status: 'loading',
  });

  useEffect(() => {
    let alive = true;
    let latestRequest = 0;
    let nextPoll = 0;

    const tick = async () => {
      if (document.hidden) return;
      const request = ++latestRequest;
      try {
        const res = await api.get('/api/runs/active' + (includeResearch ? '?research=1' : sidebar ? '?sidebar=1' : ''));
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as { runs?: BackgroundTask[]; researchSessionIds?: string[]; unread?: UnreadReply[]; sessionRevision?: string };
        if (!Array.isArray(data?.runs)) throw new Error('Invalid run list');
        if (!alive || request !== latestRequest) return;
        const runs = data.runs;
        const sessionRevision = sidebar ? data.sessionRevision : undefined;
        const replies = sidebar && Array.isArray(data.unread) ? data.unread : [];
        nextPoll = Date.now() + (runs.length ? 900 : POLL_MS - 100);
        const researchSessionIds = includeResearch && Array.isArray(data.researchSessionIds) ? data.researchSessionIds : [];
        setActivity(previous => {
          const sameRuns = previous.runs.length === runs.length && previous.runs.every((run, index) => {
            const next = runs[index];
            return run.runId === next.runId && run.sessionId === next.sessionId &&
              run.permissionMode === next.permissionMode && run.permissionScope === next.permissionScope &&
              run.messageId === next.messageId && run.lastProgressAt === next.lastProgressAt &&
              run.pending === next.pending && run.completed === next.completed && run.failed === next.failed &&
              run.approvals === next.approvals && run.approvalSince === next.approvalSince &&
              run.activity === next.activity && run.liveTps === next.liveTps && run.agentId === next.agentId && run.startedAt === next.startedAt;
          });
          const sameResearch = previous.researchSessionIds.length === researchSessionIds.length &&
            previous.researchSessionIds.every((id, index) => id === researchSessionIds[index]);
          const sameUnread = previous.unread.size === replies.length && replies.every(reply => {
            const old = previous.unread.get(reply.sessionId);
            return old?.through === reply.through && old.count === reply.count;
          });
          return sameRuns && sameResearch && sameUnread && previous.sessionRevision === sessionRevision && previous.status === 'ready'
            ? previous : { runs: sameRuns ? previous.runs : runs, researchSessionIds, sessionRevision, status: 'ready',
              unread: sameUnread ? previous.unread : new Map(replies.map(reply => [reply.sessionId, reply])) };
        });
      } catch {
        if (alive && request === latestRequest) {
          setActivity(previous => previous.status === 'error' ? previous : { ...previous, status: 'error' });
        }
      }
    };

    /**
     * 停止后的立即重拉。
     *
     * 拉两次而不是一次：`stop` 请求是 fire-and-forget（界面要立刻收，
     * 不能被一次网络往返拖住），服务端收到后还要收尾落库才发 `run_end`。
     * 所以立刻拉那次很可能仍拿到「还没结束」的快照 —— 600ms 后这次才是准的。
     * 两次都是幂等的只读请求，代价可以忽略。
     */
    const onChanged = () => {
      void tick();
      setTimeout(() => {
        if (alive) void tick();
      }, 600);
    };

    void tick();
    const timer = setInterval(() => {
      if (Date.now() >= nextPoll) void tick();
    }, 1000);
    window.addEventListener(RUNS_CHANGED_EVENT, onChanged);
    if (sidebar) window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);

    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener(RUNS_CHANGED_EVENT, onChanged);
      if (sidebar) window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [includeResearch, sidebar]);

  return activity;
}

export function useSidebarActivity() {
  const { runs, status, unread, sessionRevision } = useBackgroundActivity(false, true);
  const pending = useRef(new Set<number>());
  const markRead = useCallback(async (reply: UnreadReply) => {
    const { sessionId, through } = reply;
    if (pending.current.has(through)) return;
    pending.current.add(through);
    try {
      const res = await api.post('/api/sessions/' + encodeURIComponent(sessionId) + '/read', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ through }),
      });
      if (res.ok) notifyRunsChanged();
    } catch { /* Keep the badge until a successful read. */ }
    finally { pending.current.delete(through); }
  }, []);
  return { runs: status === 'error' ? NO_BACKGROUND_TASKS : runs, unread, markRead, sessionRevision };
}

export function useForegroundWindow() {
  const [focused, setFocused] = useState(() => !document.hidden && document.hasFocus());
  useEffect(() => {
    const update = () => setFocused(!document.hidden && document.hasFocus());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return focused;
}

// A selected chat may be behind another page, minimized, or still loading.
// Never clear a reply until that message is actually in the foreground chat.
export function useReadVisibleReply(session: Session | undefined, reply: UnreadReply | undefined,
  busy: boolean, loaded: boolean, refresh: (id: string, force: boolean) => Promise<unknown>,
  markRead: (reply: UnreadReply) => void) {
  const focused = useForegroundWindow();
  const seen = !!reply && session?.messages.some(m => m.id === reply.messageId && !m.isStreaming);
  const id = session?.id;
  useEffect(() => {
    if (!focused || !reply || reply.sessionId !== id || !loaded) return;
    if (seen) markRead(reply);
    else if (!busy) void refresh(id, true);
  }, [focused, reply, id, seen, loaded, busy, refresh, markRead]);
  return focused && seen;
}
