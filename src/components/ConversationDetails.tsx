import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowUpRight, CalendarClock, ChevronRight, FileText, GitBranch, MessageSquare,
  MessagesSquare, Search, UserRound, type LucideIcon } from 'lucide-react';
import type { TaskHighlight } from '../../shared/session-context';
import { childAttention } from '../../shared/child-chats';
import type { GitWorkspaceOverview } from '../../shared/worktree-review';
import { planAnswer } from '../answer/renderPlan';
import { api } from '../api';
import { MessagePlugin } from 'tdesign-react';
import { copyText } from '../clipboard';
import { CompactButton } from './CompactButton';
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

type CodexBatch = { count?: number; text?: string; more?: boolean; receipt?: string };

function CodexHandoff({ url, en }: { url: string; en: boolean }) {
  const preview = useDetailsData<CodexBatch>(url);
  const [updated, setUpdated] = useState<CodexBatch>();
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const { count, text, receipt, more } = updated ?? preview ?? {};
  if (count === undefined) return null;
  async function copy() {
    if (!text) return;
    if (await copyText(text)) {
      setCopied(true);
      MessagePlugin.success(en ? 'Copied. Paste it in the original Codex chat.' : '已复制，请粘贴到原 Codex 会话。');
    } else MessagePlugin.warning(en ? 'Copy failed' : '复制失败');
  }
  async function confirm() {
    if (!receipt || busy) return;
    setBusy(true);
    try {
      const response = await api.post(url + '/ack', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ receipt }),
      });
      if (!response.ok) throw Error();
      setUpdated(await response.json());
      setCopied(false);
    } catch {
      MessagePlugin.warning(en ? 'Reopen details when the chat is idle and try again.' : '请在会话空闲时重新打开详情再试。');
    } finally { setBusy(false); }
  }
  return <Section label={en ? 'Codex branch' : 'Codex 分支'}>
    <div className="px-2 pb-1 text-secondary text-[var(--td-text-color-secondary)]">
      <p>{en ? 'New replies from the original chat are read on your next Codex turn.' : '下次向 Codex 提问时，自动补入原会话的新问答。'}</p>
      {text ? <details className="mt-1" key={receipt}>
        <summary className="cursor-pointer text-[var(--td-text-color-primary)]">
          {en ? `Preview handoff (${count} ${count === 1 ? 'turn' : 'turns'})` : `预览交接内容（${count} 轮）`}
          {more && (en ? ' (more pending)' : '（还有后续）')}
        </summary>
        <pre className="my-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-sans select-text">{text}</pre>
        <p>{en ? 'Paste into the original chat, then mark as shared. Nothing is sent automatically.' :
          '请粘贴到原会话，发送后再标记已交接。Clab 不会自动发送。'}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <CompactButton theme="default" variant="outline" disabled={busy} onClick={copy}>
            {copied ? (en ? 'Copy again' : '再次复制') : (en ? 'Copy updates' : '复制增量')}
          </CompactButton>
          <CompactButton theme="default" variant="text" loading={busy} onClick={confirm}>
            {en ? 'Mark as shared' : '标记已交接'}
          </CompactButton>
        </div>
      </details> : <p>{en ? 'No updates to share.' : '暂无待交接的新问答。'}</p>}
    </div>
  </Section>;
}

function TaskHighlights({ session, en, jump }: {
  session: Session; en: boolean; jump: (id: string) => () => void;
}) {
  const data = useDetailsData<{ items: TaskHighlight[] }>('/api/sessions/' + encodeURIComponent(session.id) + '/task-highlights');
  const items = data?.items?.filter(item => session.messages.some(m => m.id === item.messageId && !m.note));
  if (!items?.length) return null;
  const labels = en ? { goal: 'Initial request', correction: 'Latest change', constraint: 'Requirement',
    decision: 'User choice', progress: 'Progress report' } :
    { goal: '最初请求', correction: '最近更正', constraint: '用户要求', decision: '用户选择', progress: '进度记录' };
  return <Section label={en ? 'Task highlights' : '任务要点'}>
    {items.map(item => <Row key={item.messageId} jump icon={item.kind === 'progress' ? MessageSquare : UserRound}
      label={labels[item.kind]} hint={item.text} title={item.text} onClick={jump(item.messageId)} />)}
  </Section>;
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

const clientOperations: Record<string, [string, string]> = {
  create: ['新建会话', 'Created chat'], message: ['发送消息', 'Sent message'],
  update: ['更新会话', 'Updated chat'], handoff: ['转交会话', 'Handed off chat'],
  branch: ['创建分支', 'Branched chat'], workflow: ['启动工作流', 'Started workflow'],
  archive: ['归档会话', 'Archived chat'], restore: ['取消归档', 'Restored chat'],
};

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
      {!isLocal && <CodexHandoff key={id} url={'/api/sessions/' + id + '/codex-sync'} en={en} />}
      {!isLocal && messages.length > 1 &&
        <TaskHighlights key={id + ':task'} session={session} en={en} jump={jump} />}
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
      {!!session.clientActions?.length && <Section label={en ? 'Recent external activity' : '近期外部操作'}>
        {session.clientActions.slice(-5).reverse().map(({ source, action, message_id, created_at }, index) => {
          const label = source + ' ' + (clientOperations[action]?.[en ? 1 : 0] ?? action);
          const time = new Date(created_at).toLocaleString(locale);
          return message_id
            ? <Row key={message_id} jump icon={MessageSquare} label={label} hint={time} onClick={jump(message_id)} />
            : <div key={index} className="px-2 py-1.5">{label}
                <time className="block text-secondary text-[var(--td-text-color-secondary)]" dateTime={created_at}>{time}</time>
              </div>;
        })}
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
