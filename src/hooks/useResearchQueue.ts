import { useCallback, useEffect, useRef, useState } from 'react';
import { isResearchContinuation, type ResearchFollowUpMode, type ResearchQueueState } from '../../shared/research-queue';
import type { ResearchArtifact, ResearchExperimentMode } from '../../shared/research-experiment';
import type { AssignmentDecision, ResearchAssignmentProposal } from '../../shared/research-assignment-proposal';
import { api } from '../api';
import { waitForSessionPermission } from '../lib/session-permissions';
import type { PermissionMode } from '../types';

export function useResearchQueue(sessionId: string | undefined, refreshMessages: (id: string, force: boolean) => void, permissionMode?: PermissionMode) {
  const path = sessionId ? `/api/research/${encodeURIComponent(sessionId)}` : '';
  const [snapshot, setSnapshot] = useState<{ path: string; data: ResearchQueueState }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const action = useRef(false);
  const generation = useRef(0);
  const scope = useRef(path);
  scope.current = path;
  const revision = useRef<{ path: string; value: string | null } | undefined>(undefined);
  const queue = snapshot?.path === path ? snapshot.data : undefined;

  const accept = useCallback((data: ResearchQueueState) => {
    if (scope.current !== path || !Array.isArray(data.items)) return;
    const previous = revision.current;
    revision.current = { path, value: data.revision };
    setSnapshot({ path, data });
    if (sessionId && previous?.path === path && data.revision && previous.value !== data.revision) {
      refreshMessages(sessionId, true);
    }
  }, [path, sessionId, refreshMessages]);

  useEffect(() => {
    setError('');
    if (!path) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        if (!action.current && !document.hidden) {
          const started = generation.current;
          const response = await api.get(path, { signal: abort.signal });
          if (response.ok) {
            const data = await response.json();
            if (started === generation.current && !action.current && !abort.signal.aborted) accept(data);
          }
        }
      } catch { /* next poll */ }
      if (!abort.signal.aborted) timer = setTimeout(poll, 1500);
    }
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [path, accept]);

  const mutate = useCallback(async (suffix: string, method: 'post' | 'delete', payload?: object, onQueued?: () => void) => {
    if (!path || action.current) return false;
    setError('');
    generation.current++;
    action.current = true;
    setPending(true);
    try {
      // Continuing a task can launch the next turn just as quickly as Send.
      const startsWork = method === 'post' && suffix !== '/stop' && suffix !== '/delegation';
      if (startsWork && sessionId && permissionMode) {
        await waitForSessionPermission(sessionId, permissionMode);
        if (scope.current !== path) return false;
        payload = { ...payload, permissionMode };
      }
      const res = await api[method](path + suffix, payload && {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? '研究队列操作失败');
      if (data.queued === true) onQueued?.();
      accept(data);
      return scope.current === path;
    } catch (err) {
      if (scope.current === path) setError((err as Error).message);
      return false;
    } finally {
      action.current = false;
      setPending(false);
    }
  }, [path, accept, sessionId, permissionMode]);

  return {
    queue, pending, error,
    continuationFor(text: string, lastQuestionId?: string) {
      const task = queue?.task;
      if (!task || task.id !== lastQuestionId || task.decision || task.experimentPending ||
          queue.active || queue.items.some(item => item.id !== task.id || item.status !== 'interrupted')) return;
      if ((task.status === 'partial' || task.status === 'interrupted') && isResearchContinuation(text)) return task.id;
    },
    decideAssignment: async (id: string, decision: AssignmentDecision) => {
      if (!sessionId || action.current) throw new Error('正在提交其他更改，请稍后重试。');
      action.current = true;
      generation.current++;
      setPending(true);
      try {
        const res = await api.post(`${path}/assignments/${encodeURIComponent(id)}/${decision}`);
        const result = await res.json() as { proposal: ResearchAssignmentProposal | null; error?: string };
        if (!res.ok) throw new Error(result.error ?? '分工变更未成功，请重试。');
        if (scope.current !== path) return;
        setSnapshot(previous => previous?.path === path
          ? { path, data: { ...previous.data, proposal: result.proposal } }
          : previous);
        refreshMessages(sessionId, true);
      } finally {
        action.current = false;
        setPending(false);
      }
    },
    submit: (text: string, mode: ResearchFollowUpMode, picks?: { knowledgePicks: string[]; onAccepted: () => void }) =>
      mutate('/follow-up', 'post', { text, mode, knowledgePicks: picks?.knowledgePicks }, picks?.onAccepted),
    stop: () => mutate('/stop', 'post'),
    resume: () => mutate('/resume', 'post'),
    setDelegated: (enabled: boolean) => mutate('/delegation', 'post', { enabled }),
    answerDecision: async (taskId: string, decisionId: string, text: string) => {
      const saved = await mutate(`/task/${encodeURIComponent(taskId)}/decision/${encodeURIComponent(decisionId)}`, 'post', { text });
      if (saved) window.dispatchEvent(new Event('clab:attention-changed'));
      return saved;
    },
    continueTask: (id: string) => mutate(`/task/${encodeURIComponent(id)}/continue`, 'post'),
    refreshEvidence: (id: string, sourceId: string, version: string, url: string) =>
      mutate(`/task/${encodeURIComponent(id)}/evidence`, 'post', { sourceId, version, url }),
    runExperiment: (id: string, mode: ResearchExperimentMode) => mutate(`/task/${encodeURIComponent(id)}/experiment`, 'post', { mode }),
    downloadArtifact: async (id: string, artifact: Omit<ResearchArtifact, 'excerpt'>) => {
      setError('');
      try {
        const response = await api.get(`${path}/task/${encodeURIComponent(id)}/experiment/${encodeURIComponent(artifact.id)}?version=${artifact.version}`);
        if (!response.ok) throw new Error('无法下载该版本的实验产物。');
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = artifact.path.split('/').at(-1) ?? artifact.id;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        if (scope.current === path) setError((err as Error).message);
      }
    },
    remove: (id: string) => mutate(`/queue/${encodeURIComponent(id)}`, 'delete'),
  };
}
