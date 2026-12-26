import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Archive, ChevronRight, ClipboardList, RefreshCw } from 'lucide-react';
import { isResearchGreeting } from '../../shared/research-queue';
import { api } from '../api';
import { useTranslation } from '../i18n';

interface GroupState {
  version: number;
  plan: string | null;
  decisions: string[];
  open_questions: string[];
  notes: string[];
  progress: Array<{ agentId: string; status: 'pending' | 'running' | 'done' | 'failed'; summary: string; updatedAt: string }>;
  stall_count: number;
  updated_by: string;
  created_at: string;
  archived_at: string | null;
  resolved_at?: string | null;
}

export function BlackboardBar({ sessionId, research, running, latestMessageId }: {
  sessionId: string; research?: boolean; running: boolean; latestMessageId?: string;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<GroupState | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveMsg, setArchiveMsg] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const request = useRef<AbortController>();

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    try {
      const r = await api.get(`/api/blackboard?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store', signal: controller.signal });
      if (!r.ok) throw new Error('无法读取黑板');
      const j = await r.json();
      if (controller.signal.aborted) return;
      const next = (j.state as GroupState | null) ?? null;
      setState(research && next?.plan && isResearchGreeting(next.plan) ? null : next);
      setLoadError(false);
    } catch {
      if (!controller.signal.aborted) setLoadError(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [research, sessionId]);

  useEffect(() => {
    void load();
    const timer = running ? setInterval(() => void load(), 5000) : undefined;
    return () => {
      clearInterval(timer);
      request.current?.abort();
    };
  }, [load, running, latestMessageId]);

  async function archive() {
    setArchiving(true);
    setArchiveMsg(null);
    try {
      const response = await api.post('/api/blackboard/archive', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '归档失败');
      setArchiveMsg(result.alreadyArchived ? '此前已归档' : `已归档 ${result.created ?? 0} 条到记忆候选（待审批）`);
      await load();
    } catch (error) {
      setArchiveMsg(error instanceof Error ? error.message : '归档失败');
    } finally {
      setArchiving(false);
    }
  }

  async function resolveTask() {
    if (!state?.plan || running) return;
    setResolving(true);
    setArchiveMsg(null);
    try {
      const response = await api.post('/api/blackboard/resolve', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, version: state.version }),
      });
      if (!response.ok) throw new Error(t('chat.blackboard.resolveFailed'));
      await load();
    } catch {
      setArchiveMsg(t('chat.blackboard.resolveFailed'));
      await load();
    } finally {
      setResolving(false);
    }
  }

  if (!state) return null;
  const done = state.progress.filter(item => item.status === 'done').length;

  return (
    <details data-blackboard-bar className="mx-auto mt-2 w-full max-w-[800px] border-t border-[var(--tc-divider)] pt-1">
      <summary className="group-setting-row">
        <ClipboardList size={16} aria-hidden="true" />
        <span>{t('chat.blackboard.title')}</span>
        <small>{loadError ? t('chat.blackboard.loadFailed') : state.resolved_at ? t('chat.blackboard.resolved')
          : state.progress.length ? t('chat.blackboard.repliedCount', { count: done }) : undefined}</small>
        <ChevronRight size={14} aria-hidden="true" className="group-setting-chevron" />
      </summary>
      <div className="group-setting-content space-y-3">
        {loadError && <p role="status">无法读取最新进度。</p>}
        {state && (
          <>
            {state.plan && <Section title="当前目标" items={[state.plan]} empty="" />}
            <Section
              title="成员进度"
              items={state.progress.map(p => (
                <>
                  <span className="flex flex-wrap gap-x-2"><span>{p.agentId}</span><span>{t(`chat.blackboard.member.${p.status}`)}</span></span>
                  {p.summary && <span className="block">{p.summary}</span>}
                </>
              ))}
              empty="暂无"
            />
            {!!state.decisions.length && <Section title={t('chat.blackboard.decisions')} items={state.decisions} empty="" />}
            {!!state.open_questions.length && <Section title={t(state.resolved_at ? 'chat.blackboard.previousQuestions' : 'chat.blackboard.questions')}
              items={state.open_questions} empty="" />}
            {!state.resolved_at && state.stall_count > 0 &&
              <p>{t('chat.blackboard.stalled', { count: state.stall_count })}</p>}
          </>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {state.plan && !state.resolved_at && <button type="button" className="tc-btn-secondary"
            disabled={running || resolving} onClick={() => void resolveTask()}>{t('chat.blackboard.markResolved')}</button>}
          {state?.archived_at ? <span>已归档到记忆</span> : state && (
            <button type="button" className="tc-btn-secondary" disabled={archiving} onClick={() => void archive()}>
              <Archive size={14} aria-hidden="true" />{archiving ? '归档中…' : '归档到记忆'}
            </button>
          )}
          <button type="button" className="tc-icon-btn size-8" title="刷新黑板" aria-label="刷新黑板"
            disabled={loading} onClick={() => void load()}>
            <RefreshCw size={14} aria-hidden="true" className={loading ? 'animate-spin' : undefined} />
          </button>
        </div>
        {archiveMsg && <p role="status">{archiveMsg}</p>}
      </div>
    </details>
  );
}

function Section({ title, items, empty }: { title: string; items: ReactNode[]; empty: string }) {
  return (
    <div>
      <div style={{ color: 'var(--td-text-color-placeholder)' }}>{title}</div>
      {items.length === 0 ? (
        <div style={{ color: 'var(--td-text-color-placeholder)' }}>{empty}</div>
      ) : (
        <ul className="m-0 mt-0.5 flex list-none flex-col gap-0.5 p-0" role="list">
          {items.slice(-4).map((t, i) => (
            <li key={i} style={{ color: 'var(--td-text-color-secondary)' }}>
              {t}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
