import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowUpRight, CalendarClock, ChevronRight, FileText, GitBranch, MessageSquare,
  MessagesSquare, Search, UserRound, type LucideIcon } from 'lucide-react';
import { childAttention } from '../../shared/child-chats';
import type { GitWorkspaceOverview } from '../../shared/worktree-review';
import { planAnswer } from '../answer/renderPlan';
import { api } from '../api';
import { composerUsage } from '../composerActions';
import { useTranslation } from '../i18n';
import type { Session } from '../types';
import { childStatusLabel, type ChildHub } from './ChildChats';
import type { ScheduleTaskView } from './ScheduleDialog';

export interface ConversationDetailsProps {
  session: Session;
  childHub: ChildHub;
  onMessage: (id: string) => void;
  onGit: () => void;
  onSchedules: () => void;
}

// Read snapshots only while the popover is open. A missing repository is normal.
function useDetailsData<T>(url?: string) {
  const [data, setData] = useState<T>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.get(url, { cache: 'no-store', signal }).then(async response => {
      if (!response.ok) return;
      const result = await response.json();
      if (!signal.aborted) setData(result);
    }).catch(() => { /* Unavailable integrations have no rows. */ });
    return () => controller.abort();
  }, [url]);
  return data;
}

function Row({ icon: Icon, label, hint, title, onClick, jump, warning }: {
  icon: LucideIcon; label: string; hint?: string; title?: string; onClick: () => void;
  jump?: boolean; warning?: boolean;
}) {
  const Arrow = jump ? ArrowUpRight : ChevronRight;
  return <button type="button" className="tc-list-item flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left"
    title={title || label} onClick={onClick}>
    <Icon size={14} className="shrink-0 text-[var(--td-text-color-secondary)]" aria-hidden />
    <span className="min-w-0 flex-1">
      <span className="block truncate">{label}</span>
      {hint && <span className={'block truncate text-secondary ' + (warning ? 'text-[var(--td-warning-color)]' : 'text-[var(--td-text-color-secondary)]')}>{hint}</span>}
    </span>
    <Arrow size={14} className="shrink-0 text-[var(--td-text-color-placeholder)]" aria-hidden />
  </button>;
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return <div className="pt-1">
    <h3 className="px-2 pb-0.5 pt-1 text-secondary font-medium text-[var(--td-text-color-secondary)]">{label}</h3>
    {children}
  </div>;
}

export function recentFiles(messages: Session['messages'], limit = 5) {
  const found = new Map<string, string>();
  // Use the same Markdown rules as replies. Never open model-supplied paths directly.
  for (const message of messages.slice(-40).reverse()) {
    if (message.role !== 'assistant' || message.isStreaming || message.note || !message.content.includes('](')) continue;
    for (const part of planAnswer(message.content, { localFiles: true, figures: true, videos: true, imageLinks: true })) {
      if (part.kind !== 'links') continue;
      for (const item of part.items) {
        if (!item.localFile || !item.linkedFile || found.has(item.localFile)) continue;
        found.set(item.localFile, message.id);
        if (found.size === limit) return [...found];
      }
    }
  }
  return [...found];
}

function matches(messages: Session['messages'], query: string) {
  const results = [];
  for (let i = messages.length - 1; i >= 0 && results.length < 20; i--) {
    const { id, content, role, note } = messages[i];
    if (note || !content) continue;
    const at = content.toLowerCase().indexOf(query);
    if (at === -1) continue;
    const excerpt = (at > 6 ? '…' : '') + content.slice(Math.max(0, at - 6), at + query.length + 60);
    results.push({ id, role, excerpt });
  }
  return results;
}

export function ConversationDetails({ session, childHub, onMessage, onSchedules, onGit, onClose }:
  ConversationDetailsProps & { onClose: () => void }) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const { messages, isLocal, cwd } = session;
  const id = encodeURIComponent(session.id);
  const git = useDetailsData<GitWorkspaceOverview>(!isLocal && cwd && session.kind !== 'group'
    ? '/api/sessions/' + id + '/workspace-git/status' : undefined);
  const schedules = useDetailsData<{ tasks: ScheduleTaskView[] }>(!isLocal ? '/api/schedules?sessionId=' + id : undefined);
  const tasks = schedules?.tasks?.filter(task => task.sessionId === session.id) ?? [];
  const children = childHub.nodes.filter(node => node.parentId === session.id)
    .sort((a, b) => Number(childAttention(b)) - Number(childAttention(a)) || b.updated.localeCompare(a.updated));
  const files = useMemo(() => recentFiles(messages), [messages]);
  const usage = session.kind === 'group' ? undefined : composerUsage(session).context;
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const results = useMemo(() => query ? matches(messages, query) : [], [messages, query]);
  const go = (action: () => void) => () => { onClose(); action(); };
  const jump = (messageId: string) => go(() => onMessage(messageId));
  const placeholder = en ? 'Search this chat' : '搜索本会话';
  const count = git?.stagedFiles && git.unstagedFiles ? new Set([...git.stagedFiles, ...git.unstagedFiles]).size : undefined;
  const changes = count ? (en ? count + (count === 1 ? ' changed file' : ' changed files') : count + ' 个文件有改动')
    : (en ? 'Working tree clean' : '工作区无改动');

  function scheduleStatus(task: ScheduleTaskView) {
    if (task.runtime?.running) return t('sched.running');
    if (task.timing?.kind === 'once' && !task.nextRunAt && task.lastStatus) return t(`sched.result.${task.lastStatus}`);
    if (!task.enabled) return t('sched.paused');
    if (!task.nextRunAt) return;
    return t('sched.nextRun') + ' ' + new Date(task.nextRunAt).toLocaleString(locale, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
  }

  return <>
    <label className="mx-1 flex items-center gap-2 px-1 py-1.5 text-[var(--td-text-color-secondary)]">
      <Search size={14} aria-hidden />
      <input type="search" autoFocus className="h-6 min-w-0 flex-1 bg-transparent text-body text-[var(--td-text-color-primary)]"
        aria-label={placeholder} placeholder={placeholder} value={search} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && results[0]) jump(results[0].id)();
        }} />
    </label>
    {query ? <>
      {!results.length && <p className="px-2 py-3 text-secondary text-[var(--td-text-color-secondary)]">{en ? 'No matching messages' : '没有匹配的消息'}</p>}
      {results.map(result => <Row key={result.id} jump icon={result.role === 'user' ? UserRound : MessageSquare}
        label={result.excerpt} onClick={jump(result.id)} />)}
    </> : <>
      {git && count !== undefined && <Row icon={GitBranch} label={git.branch || git.head.slice(0, 8)}
        hint={[git.managed && (en ? 'Worktree' : '独立工作树'), changes, git.conflicted ? (en ? 'Conflicts' : '有冲突')
          : git.stagedFiles.length > 0 && (en ? git.stagedFiles.length + ' staged' : '已暂存 ' + git.stagedFiles.length)].filter(Boolean).join(en ? ', ' : '，')}
        title={en ? `Review Git changes in ${cwd}` : `查看 Git 改动（${cwd}）`} warning={git.conflicted} onClick={go(onGit)} />}
      {!!files.length && <Section label={en ? 'Recent files in replies' : '近期回复中的文件'}>
        {files.map(([path, messageId]) => <Row key={path} icon={FileText} label={path.split(/[\\/]/).pop() || path}
          title={en ? `Go to reply (${path})` : `跳到原回复（${path}）`} jump onClick={jump(messageId)} />)}
      </Section>}
      {!!children.length && <Section label={en ? 'Side chats' : '子对话'}>
        {children.map(node => <Row key={node.id} icon={MessagesSquare} label={node.title || node.memberName || node.agentId}
          hint={childStatusLabel(node, en)} warning={childAttention(node)} onClick={go(() => childHub.open(node.id))} />)}
      </Section>}
      {!!tasks.length && <Section label={t('sched.title')}>
        {tasks.map(task => <Row key={task.id} icon={CalendarClock} label={task.name || task.prompt.split(/\r?\n/)[0]}
          hint={scheduleStatus(task)} onClick={go(onSchedules)} />)}
      </Section>}
      {usage && <Section label={en ? 'Context used' : '上下文占用'}>
        <div className="flex items-center gap-3 px-2 pb-2 text-secondary tabular-nums">
          <progress className="h-1.5 min-w-0 flex-1 accent-[var(--td-brand-color)]" value={usage.used} max={usage.size} />
          {usage.used.toLocaleString(locale)} / {usage.size.toLocaleString(locale)}
        </div>
      </Section>}
    </>}
  </>;
}
