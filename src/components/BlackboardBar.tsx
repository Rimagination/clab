import { useCallback, useEffect, useRef, useState, useMemo } from 'react';
import { GroupProgress } from './GroupProgress';
import type { GroupProgressState } from '../hooks/useGroupChat';
import { useFileMentions } from '../hooks/useFileMentions';
import type { Message, RegisteredAgent } from '../types';
import { AgentAvatar } from './AgentAvatar';
import { ChatFileCard } from './ChatFileCard';
import { CompactButton } from './CompactButton';
import { planAnswer } from '../answer/renderPlan';
import { resourceInfo, type Resource } from '../answer/resources';
import { CheckCircle2, CircleDashed, CircleX, LoaderCircle, Archive, ChevronRight, ClipboardList, RefreshCw } from 'lucide-react';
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

// Keep process notes short. A partial URI or Markdown target must never become a link.
function concise(raw?: string) {
  return raw?.replace(/!?\[([^\]]+)\]\([^)]*(?:\)|$)/g, '$1')
    .replace(/(?:file:\/{2,3}|[a-z]:[\\/]|(?<!\S)\/)[^\s，。；）)]+/gi, '')
    .replace(/[*_`]{2,}|`/g, '').replace(/^\s*(?:结论\s*)?t\d+\s*(?:已)?完成(?:[：:。.]|$)\s*/i, '')
    .replace(/[（(]\s*(?:与\s*)?[）)]?\s*$/, '').trim();
}

export function BlackboardBar({ sessionId, research, running, latestMessageId, progress, onStop, messages, members, inline, showBoard }: {
  inline: boolean;
  showBoard: boolean;
  progress?: GroupProgressState; onStop: () => void; messages: Message[]; members: RegisteredAgent[];
  sessionId: string; research?: boolean; running: boolean; latestMessageId?: string;
}) {
  const { t, locale } = useTranslation();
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
    if (!showBoard) return;
    void load();
    const timer = running ? setInterval(() => void load(), 5000) : undefined;
    return () => {
      clearInterval(timer);
      request.current?.abort();
    };
  }, [load, running, latestMessageId, showBoard]);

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

  const zh = locale === 'zh';
  // Resolve links from full replies only. The blackboard summaries are truncated and cannot authorize files.
  const { deliveries, question } = useMemo(() => {
    const results = new Map<string, Map<string, { item: Resource; messageId: string }>>();
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === 'user') return { deliveries: results, question: message.content.trim() };
      if (!message.agentId || message.isStreaming || message.note || !message.content) continue;
      const links = planAnswer(message.content, { localFiles: true, figures: true, videos: true, imageLinks: true })
        .flatMap(segment => segment.kind === 'links' ? segment.items : []);
      for (const link of links) {
        if (!link.localFile) continue;
        const files = results.get(message.agentId) ?? new Map();
        if (!files.has(link.localFile)) files.set(link.localFile, { item: resourceInfo(link), messageId: message.id });
        results.set(message.agentId, files);
      }
    }
    return { deliveries: results, question: '' };
  }, [messages]);
  const mentions = useMemo(() => Array.from(deliveries.values()).flatMap(files => [...files.values()]), [deliveries]);
  const available = useFileMentions(mentions);

  if (!progress && (!state || (running && inline))) return null;
  const memberRow = (id: string, name: string, status: string, label: string, task?: string, detail?: string, showResult = true, action?: React.ReactNode) => {
    const agent = members.find(m => m.id === id);
    const display = agent?.name || name || id || (zh ? '成员' : 'Member');
    const files = showResult && status === 'done' && (progress || !question || !state?.plan || question === state.plan.trim())
      ? [...(deliveries.get(id) ?? [])].filter(([, { item, messageId }]) => available(messageId, item.url)) : [];
    const summary = concise(detail);
    const assignment = concise(task);
    const Status = status === 'done' ? CheckCircle2 : status === 'running' ? LoaderCircle :
      status === 'failed' ? CircleX : CircleDashed;
    const note = summary && summary !== assignment && (!files.length || !detail?.includes('](')) ? summary : '';
    return <div className="tc-round-member" data-member-status={status}>
      <span className="self-start inline-flex" data-group-mention-avatar={agent?.id}>
        <AgentAvatar id={id} name={display} icon={agent?.icon} src={agent?.logoUrl} color={agent?.color}
          tileSize={28} showStatus={false} showTooltip={false} />
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <strong className="truncate font-medium" title={display}>{display}</strong>
          <span className="tc-round-status">
            <Status size={13} aria-hidden="true" className={status === 'running' ? 'motion-safe:animate-spin' : ''} />
            {label}
          </span>
          {action}
        </div>
        {(assignment || note || files.length > 0) && <div className="tc-bubble-assistant tc-round-bubble" data-group-bubble="">
          {assignment && <p>{assignment}</p>}
          {note && <p>{note}</p>}
          {files.map(([path, { item, messageId }]) =>
            <ChatFileCard key={path} compact item={item} messageId={messageId} />)}
        </div>}
      </div>
    </div>;
  };

  const board = showBoard && state && <div className="tc-round-board">
    {loadError && <p role="status">{t('chat.blackboard.loadFailed')}</p>}
    {state.plan && (!inline || state.plan.trim() !== question) &&
      <Section title={zh ? '当前目标' : 'Goal'} items={[state.plan]} />}
    {!progress?.steps.length && state.progress.length > 0 && <ul className="tc-round-members">
      {state.progress.map((item, i) => <li key={item.agentId + i}>
        {memberRow(item.agentId, '', item.status, t(`chat.blackboard.member.${item.status}`), undefined, item.summary)}
      </li>)}
    </ul>}
    <Section title={t('chat.blackboard.decisions')} items={state.decisions} />
    <Section title={t(state.resolved_at ? 'chat.blackboard.previousQuestions' : 'chat.blackboard.questions')} items={state.open_questions} />
    {!state.resolved_at && state.stall_count > 0 && <p>{t('chat.blackboard.stalled', { count: state.stall_count })}</p>}
    <div className="tc-round-actions">
      {state.plan && !state.resolved_at && <CompactButton variant="outline" disabled={running || resolving}
        onClick={() => void resolveTask()}>{t('chat.blackboard.markResolved')}</CompactButton>}
      {state.resolved_at && progress && <span>{t('chat.blackboard.resolved')}</span>}
      {state.archived_at ? <span>{zh ? '已归档到记忆' : 'Archived'}</span> :
        <CompactButton variant="text" disabled={archiving} onClick={() => void archive()}>
          <Archive size={14} aria-hidden="true" />{zh ? archiving ? '归档中…' : '归档到记忆' : 'Archive to memory'}
        </CompactButton>}
      <button type="button" className="tc-icon-btn ml-auto" title={zh ? '刷新黑板' : 'Refresh'} aria-label={zh ? '刷新黑板' : 'Refresh'}
        disabled={loading} onClick={() => void load()}>
        <RefreshCw size={14} aria-hidden="true" className={loading ? 'animate-spin' : undefined} />
      </button>
    </div>
    {archiveMsg && <p role="status">{archiveMsg}</p>}
  </div>;

  const lastDone = new Map(progress?.steps.filter(s => s.status === 'done').map(s => [s.agentId, s.taskId]));
  const placement = inline ? '-mx-2' : '-mx-2 mt-2';
  if (progress) return <div className={placement}>
    <GroupProgress key={progress.roundId} sessionId={sessionId} inline={inline} progress={progress} onStop={onStop} member={(step, status, action) =>
      memberRow(step.agentId, step.name, step.status, status, step.task, step.detail,
        lastDone.get(step.agentId) === step.taskId,action)}>
      {!running && board}
    </GroupProgress>
  </div>;
  if (!showBoard || !state) return null;
  const done = state.progress.filter(item => item.status === 'done').length;
  return <div className={placement}>
    <details data-blackboard-bar className="tc-round-thread tc-chat-column" open={inline && !state.resolved_at && (!question || !state.plan || state.plan.trim() === question)}>
      <summary className="group-setting-row">
        <ClipboardList size={16} aria-hidden="true" />
        <span>{t('chat.blackboard.title')}</span>
        <small>{loadError ? t('chat.blackboard.loadFailed') : state.resolved_at ? t('chat.blackboard.resolved')
          : state.progress.length ? t('chat.blackboard.repliedCount', { count: done }) : undefined}</small>
        <ChevronRight size={14} aria-hidden="true" className="group-setting-chevron" />
      </summary>
      <div className="tc-round-details">{board}</div>
    </details>
  </div>;
}

function Section({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return <div className="tc-round-section">
    <span>{title}</span>
    <div>{items.slice(-4).map((item, index) => <p key={index}>{concise(item)}</p>)}</div>
  </div>;
}
