import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { CircleAlert, Clock3, GitPullRequest, Inbox, CirclePause, MessageCircleQuestion, MessagesSquare, MessageSquare,
  ChevronRight, ArrowDown, ArrowUp, RefreshCw, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { Popconfirm } from 'tdesign-react';
import { GuestNotice } from './GuestSharing';
import type { ResearchAttentionItem } from '../../shared/research-queue';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { refreshFleet } from '../fleet';
import { useOverflowY } from '../hooks/useOverflowY';
import { CompactButton } from './CompactButton';
import { AssistantHandoffButton, scheduleFailure } from './AssistantHandoff';
import { WorkActivityMap } from './WorkActivityMap';
import { WorkInboxDetail, type InboxActions, type InboxRow } from './WorkInbox';
import './attention-inbox.css';

export function useAttentionInbox() {
  const [items, setItems] = useState<ResearchAttentionItem[]>();
  useEffect(() => {
    let known: Set<string> | undefined;
    let request: AbortController;
    async function refresh() {
      request?.abort();
      const current = new AbortController();
      request = current;
      try {
        const res = await api.get('/api/attention', { signal: current.signal });
        if (!res.ok) return;
        const data = await res.json();
        if (current.signal.aborted || !Array.isArray(data.items)) return;
        const entries = data.items as ResearchAttentionItem[];
        const previous = known;
        if (previous && (document.hidden || !document.hasFocus()) &&
            entries.some(({ decision }) => !decision.answer && !previous.has(decision.id))) {
          const bridge = (window as Window & { clab?: { notifyAttention?: () => void } }).clab;
          bridge?.notifyAttention?.();
        }
        known = new Set(entries.map(({ decision }) => decision.id));
        setItems(entries);
      } catch { /* Keep the previous snapshot until the local service responds. */ }
    }
    void refresh();
    const timer = setInterval(refresh, 6000);
    window.addEventListener('focus', refresh);
    window.addEventListener('clab:attention-changed', refresh);
    return () => {
      request?.abort();
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('clab:attention-changed', refresh);
    };
  }, []);
  return items;
}

const labels = {
  external: ['外部会话待回复', 'External input needed'],
  personal: ['助理提醒', 'Reminder'],
  approval: ['等待审批', 'Approval requested'], decision: ['等待决定', 'Decision needed'],
  failed: ['执行失败', 'Failed'], interrupted: ['已中断', 'Interrupted'],
  question: ['成员提问', 'Question'], queue: ['队列已暂停', 'Queue paused'],
  pr: ['有更新', 'Updated'], research: ['等待答复', 'Awaiting reply'],
  schedule: ['执行失败', 'Failed'], record: ['已处理', 'Handled'],
};
const icons = { external: MessagesSquare, approval: ShieldCheck, decision: MessageCircleQuestion, failed: MessageSquare,
  interrupted: MessageSquare, question: MessageCircleQuestion, queue: CirclePause,
  pr: GitPullRequest, research: MessagesSquare, schedule: Clock3, personal: Clock3, record: Inbox };
const kindOf = (row: InboxRow) => row.type === 'notice' ? row.item.kind : row.type === 'record' ? row.kind : row.type;
const outcomes: Partial<Record<keyof typeof icons, [string, string]>> = {
  approval: ['审批已处理', 'Request handled'], question: ['已答复', 'Answered'],
  research: ['已答复', 'Answered'], decision: ['已答复', 'Answered'], pr: ['已读', 'Read'],
};
const hostOf = (row: InboxRow) => row.type === 'schedule' && row.machine.hostId ? row.machine.hostName : row.host?.name;

function waitingForUser(row: InboxRow) {
  return !row.done && ['approval','question','decision','research','external'].includes(kindOf(row));
}

function waitLabel(start: number, now: number, en: boolean) {
  const minutes = Math.max(0, Math.floor((now - start) / 60000));
  const h = Math.floor(minutes / 60);
  if (!minutes) return en ? 'Just now' : '刚刚';
  if (h >= 24) return en ? 'Waiting ' + Math.floor(h / 24) + 'd' : '已等 ' + Math.floor(h / 24) + ' 天';
  if (h) return en ? 'Waiting ' + h + 'h' : '已等 ' + h + ' 小时';
  return en ? 'Waiting ' + minutes + 'm' : '已等 ' + minutes + ' 分钟';
}

// Never bundle approvals, questions, remote hosts or already handled events.
function failureSummary(row: InboxRow) {
  if (row.host || row.done || row.ignored) return;
  if (row.type === 'schedule' && !row.machine.hostId && row.item.run.status === 'error') {
    return scheduleFailure(row.title, row.item.run);
  }
  if (row.type === 'notice' && row.item.sessionId !== ASSISTANT_SESSION_ID &&
      (row.item.kind === 'failed' || row.item.kind === 'interrupted')) {
    return [row.title, row.item.sessionId, row.item.kind, row.item.detail].filter(Boolean).join('  ');
  }
}

function InboxItem({ row, title, onRemove, onUpdate, busy, act, now, jump, select, picked, togglePick, ...actions }: InboxActions & {
  picked?: boolean;
  togglePick: () => void;
  row: InboxRow;
  now: number;
  jump?: { id: string };
  select: (id: string) => void;
  title: string;
  onRemove: () => void;
  onUpdate: (state: 'ignored' | 'restore') => void;
  busy: boolean;
  act: (task: () => Promise<void>) => void;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (jump?.id !== row.id) return;
    setExpanded(true);
    trigger.current?.focus({ preventScroll: true });
    trigger.current?.scrollIntoView({ block: 'start' });
  }, [jump, row.id]);
  const subject = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = subject.current;
    if (!expanded || !node) return;
    const measure = () => setClipped(node.scrollWidth > node.clientWidth + 1);
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(node);
    return () => resize.disconnect();
  }, [expanded, title]);
  const detailId = useId();
  const kind = kindOf(row);
  const Icon = icons[kind];
  const machine = hostOf(row);
  const date = row.at ? new Date(row.at) : null;
  const elapsed = date && waitingForUser(row) && waitLabel(row.at, now, en);
  const day = date && (date.toDateString() === new Date().toDateString() ? (en ? 'Today' : '今天') :
    date.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) }));
  const time = date && date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const run = row.type === 'schedule' ? row.item.run : undefined;
  const step = run?.steps && run.steps.length > 1 ? run.steps.findIndex(entry => entry.status === 'error') + 1 : 0;
  const failed = !row.done && (kind === 'failed' || run?.status === 'error');
  const failure = failureSummary(row);
  const outcome = run ? t('sched.resumed') : outcomes[kind]?.[en ? 1 : 0] ?? t('attention.handled');
  const status = row.ignored ? t('attention.ignored') : row.done ? outcome
    : step ? t('sched.stepFailed', { n: step }) : labels[kind][en ? 1 : 0];
  const label = [machine, title, status].filter(Boolean).join(' ');
  const canRestore = row.ignored && row.type !== 'record';
  const left = <>
    <span className="inbox-symbol"><Icon size={16} aria-hidden="true" /></span>
    <span className="inbox-line">
      {machine && <span className="inbox-machine truncate">{machine}</span>}
      <span className="truncate font-medium" ref={subject}>{title}</span>
      <span className="inbox-status" data-failed={failed}>
        {failed && <CircleAlert size={14} aria-hidden="true" />}{status}
      </span>
      <ChevronRight className="inbox-chevron" aria-hidden="true" size={14} />
    </span>
  </>;
  return <li className="inbox-item" data-inbox-kind={kind} data-inbox-host={row.host?.id}
    data-remote-schedule-run={run?.id} data-status={run?.status} data-expanded={expanded}>
    <div className="inbox-row tc-list-item">
      {failure && picked !== undefined && <input type="checkbox" checked={picked} disabled={busy}
        className="shrink-0 accent-[var(--td-brand-color)]" data-inbox-pick={row.id}
        aria-label={(en ? 'Select ' : '选择') + title} onChange={togglePick} />}
      <button type="button" className="inbox-summary" data-inbox-toggle aria-expanded={expanded} aria-controls={detailId}
        ref={trigger} title={label} onClick={() => { select(row.id); setExpanded(!expanded); }}>{left}</button>
      <div className="inbox-end" data-has-date={!!date}>
        {date && <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}
          className="text-secondary tabular-nums">{elapsed || day + ' ' + time}</time>}
        <div className="inbox-actions">
          {row.done ? <Popconfirm placement="bottom-right" content={t('attention.removeConfirm')}
            confirmBtn={t('attention.remove')} cancelBtn={t('attention.answerCancel')} onConfirm={onRemove}>
            <CompactButton theme="danger" variant="text" disabled={busy}>{t('attention.remove')}</CompactButton>
          </Popconfirm> : <CompactButton variant="text" theme="default" disabled={busy} title={t('attention.ignoreHint')}
            onClick={() => onUpdate('ignored')}>{t('attention.ignore')}</CompactButton>}
        </div>
      </div>
    </div>
    {expanded && <div id={detailId} className="inbox-detail text-body">
      {clipped && <h2 className="text-body-lg font-medium">{title}</h2>}
      {date && row.type !== 'schedule' && <p className="text-secondary text-[var(--td-text-color-secondary)]">{date.toLocaleString(locale)} {elapsed}</p>}
      {machine && row.type !== 'schedule' && <p className="text-secondary text-[var(--td-text-color-secondary)]">{machine}</p>}
      {row.ignored && <p className="text-secondary text-[var(--td-text-color-secondary)]">{t('attention.ignoreHint')}</p>}
      {canRestore && <button type="button" className="tc-btn-secondary w-fit" disabled={busy}
        onClick={() => onUpdate('restore')}>{t('attention.restore')}</button>}
      <WorkInboxDetail {...actions} row={row} title={title} busy={busy} act={act} />
      {failure && picked === undefined && <div className="mt-2">
        <AssistantHandoffButton kind={row.type === 'schedule' ? 'schedule' : 'inbox'} items={[failure]} disabled={busy} />
      </div>}
    </div>}
  </li>;
}

export function AttentionInbox({ items, sessionTitle, guestCount = 0, ...actions }: InboxActions & {
  guestCount?: number;
  sessionTitle: (id: string) => string;
  items: ResearchAttentionItem[] | undefined;
}) {
  const { work } = actions;
  const { t, locale } = useTranslation();
  const [history, setHistory] = useState(false);
  const [search, setSearch] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const clearIds = useRef<string[]>([]);
  const { ref, overflowing, el } = useOverflowY<HTMLDivElement>();
  const ready = work.ready && items !== undefined;
  const titleOf = (row: InboxRow) => row.type === 'approval' && !row.host ? sessionTitle(row.item.sessionId) : row.title;
  const term = search?.trim().toLocaleLowerCase();
  // Preserve the chronological order within each group. A stream of failures
  // should never push a request that is blocking a live task below the fold.
  const rows = history ? work.history : [...work.pending.filter(waitingForUser),
    ...work.pending.filter(row => !waitingForUser(row))];
  const visible = !term ? rows : rows.filter(row =>
    [titleOf(row), hostOf(row), row.type === 'schedule' && row.item.run.error,
      row.type === 'notice' && row.item.detail, row.type === 'research' && row.item.sessionTitle]
      .some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(term)));
  const today = new Date().toDateString();
  const [picks, setPicks] = useState<Set<string>>();
  const eligible = history ? [] : visible.filter(row => failureSummary(row));
  const selected = eligible.filter(row => picks?.has(row.id));
  useEffect(() => setPicks(undefined), [history, term]);
  const handled = work.history.filter(row => !row.ignored && new Date(row.at).toDateString() === today).length;
  const issues = history ? [] : [...work.hosts.filter(h => h.error).map(h => h.hostName + ' ' + h.error),
    ...work.workspaces.filter(h => h.error).map(h => h.name + ' ' + h.error)];

  const [now, setNow] = useState(Date.now);
  const [jump, setJump] = useState<{ id: string }>();
  const [current, select] = useState('');
  const [advance, setAdvance] = useState<{ from: string; next: string[] }>();
  const queue = visible.filter(waitingForUser).map(row => row.id);
  const move = (id: string) => { select(id); setJump({ id }); };
  const step = (by: number) => {
    const index = queue.indexOf(current);
    if (!busy && queue.length) move(queue[((index < 0 ? (by > 0 ? -1 : 0) : index) + by + queue.length) % queue.length]);
  };
  useEffect(() => {
    if (history || !queue.length) return;
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, [history, queue.length]);
  useEffect(() => {
    if (!advance) return;
    const next = advance.next.find(id => queue.includes(id));
    if (!history && !queue.includes(advance.from) && next) move(next);
    setAdvance(undefined);
  }, [advance, history, queue]);
  useEffect(() => {
    if (history || !queue.length || busy) return;
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || !event.altKey || event.ctrlKey || event.shiftKey || event.metaKey ||
          (event.target as HTMLElement)?.closest?.('input, textarea, [contenteditable=true], [role=dialog]')) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      step(event.key === 'ArrowDown' ? 1 : -1);
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  async function act(task: () => Promise<void>, from?: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError('');
    try {
      await task();
      if (from && queue.includes(from)) {
        const index = queue.indexOf(from);
        setAdvance({ from, next: [...queue.slice(index + 1), ...queue.slice(0, index)] });
      }
    }
    catch (cause) { setError((cause as Error).message || t('attention.submitFailed')); }
    finally { pending.current = false; setBusy(false); }
  }
  function changeTab(next: boolean) {
    setJump(undefined); select('');
    setHistory(next); setSearch(undefined); setError('');
    el?.scrollTo(0, 0);
  }
  return <section data-attention-inbox className="inbox-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg bg-[var(--tc-surface-content)]">
    <div className="inbox-column shrink-0">
      <header className="inbox-header">
        <div className="inbox-intro">
          <h1 className="text-display font-semibold">{!ready && !work.count && !guestCount ? t('attention.loading') :
            work.count + guestCount ? t('attention.summary', { count: work.count + guestCount }) : t('attention.empty')}</h1>
          {handled > 0 && <button type="button" className="text-body text-[var(--td-text-color-secondary)]"
            onClick={() => changeTab(true)}>{t('attention.handledToday', { count: handled })}</button>}
        </div>
        <div className="inbox-tools ml-auto flex max-w-full shrink-0 items-center gap-1">
          {search !== undefined && <input type="search" autoFocus className="tc-input h-8 w-56 min-w-0 px-2 text-body"
            aria-label={t('attention.search')} placeholder={t('attention.search')} value={search}
            onChange={e => setSearch(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Escape') setSearch(undefined); }} />}
          <button className="tc-icon-btn size-8 shrink-0" type="button" aria-label={t('attention.search')} title={t('attention.search')}
            aria-pressed={search !== undefined} onClick={() => setSearch(search === undefined ? '' : undefined)}>
            <Search size={16} aria-hidden="true" />
          </button>
          <button className="tc-icon-btn size-8 shrink-0" type="button" aria-label={t('attention.refresh')} title={t('attention.refresh')}
            onClick={() => {
              window.dispatchEvent(new Event('clab:attention-changed'));
              window.dispatchEvent(new Event('clab:pull-request-watch-changed'));
              refreshFleet(); void work.refreshRemote();
            }}><RefreshCw size={16} aria-hidden="true" /></button>
        </div>
      </header>
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-2 pb-1">
        <div className="flex items-center gap-5" role="group" aria-label={t('nav.attention')}>
          {[false, true].map(past => <button key={String(past)} type="button" aria-pressed={history === past}
            className={`inbox-tab text-body-lg ${history === past ? 'font-semibold' : 'text-[var(--td-text-color-secondary)]'}`}
            onClick={() => changeTab(past)}>{past ? t('attention.history') : t('attention.pending')}</button>)}
        </div>
        {!history && queue.length > 1 && <div className="flex items-center gap-1 text-secondary text-[var(--td-text-color-secondary)]">
          <span>{queue.includes(current) ? queue.indexOf(current) + 1 + ' / ' + queue.length : locale === 'en' ? 'Review' : '连续处理'}</span>
          {([-1, 1] as const).map(by => {
            const Icon = by > 0 ? ArrowDown : ArrowUp;
            const label = (locale === 'en' ? (by > 0 ? 'Next request' : 'Previous request') : (by > 0 ? '下一项' : '上一项')) +
              (by > 0 ? ' (Alt+↓)' : ' (Alt+↑)');
            return <button key={by} disabled={busy} className="tc-icon-btn h-8 w-8" title={label} aria-label={label}
              onClick={() => step(by)}><Icon size={16} strokeWidth={1.75} /></button>;
          })}
        </div>}
        {history && work.history.length > 0 && !term && <Popconfirm placement="bottom-right"
          content={t('attention.clearConfirm')} confirmBtn={t('attention.clear')} cancelBtn={t('attention.answerCancel')}
          onVisibleChange={open => { if (open) clearIds.current = work.history.map(row => row.id); }}
          onConfirm={() => void act(() => work.update('deleted', clearIds.current))}>
          <CompactButton variant="text" theme="default" disabled={busy} icon={<Trash2 size={14} />}>{t('attention.clear')}</CompactButton>
        </Popconfirm>}
      </div>
      {!history && (eligible.length > 1 || picks) && <div className="flex flex-wrap items-center gap-2 pb-1">
        {picks && <>
          <CompactButton variant="text" theme="default" onClick={() => setPicks(new Set(
            selected.length === eligible.length ? [] : eligible.map(row => row.id)))}>
            {selected.length === eligible.length ? (locale === 'en' ? 'Clear selection' : '取消全选') : (locale === 'en' ? 'Select all' : '全选')}
          </CompactButton>
          <AssistantHandoffButton kind="inbox" disabled={busy || work.offline}
            items={selected.map(row => failureSummary(row)!)} count={selected.length} />
        </>}
        <CompactButton variant="text" theme="default" data-inbox-batch onClick={() => setPicks(picks ? undefined : new Set())}>
          {picks ? (locale === 'en' ? 'Cancel' : '取消') : (locale === 'en' ? 'Select failed tasks' : '批量处理异常任务')}
        </CompactButton>
      </div>}
      {work.offline && <p role="status" className="py-1 text-secondary">{locale === 'en' ? 'Some tasks could not be refreshed.' : '部分提醒暂时无法刷新。'}</p>}
      {error && <p className="inbox-error text-body text-[var(--tc-status-danger)]" role="alert">{error}</p>}
    </div>
    <div className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto" ref={ref} data-fade={overflowing ? '1' : undefined}>
      <div className="inbox-column pt-2">
        {!history && !term && <GuestNotice title={sessionTitle} pendingOnly />}
        {issues.map((issue, i) => <p key={i} className="inbox-error py-2 text-secondary" role="status">{issue}</p>)}
        {visible.length > 0 ? <ul className="min-w-0 list-none">
          {visible.map(row => {
            const title = titleOf(row);
            return <InboxItem {...actions} key={row.id} row={row} title={title} busy={busy} now={now}
              picked={picks?.has(row.id)} togglePick={() => setPicks(prev => {
                const next = new Set(prev);
                if (!next.delete(row.id)) next.add(row.id);
                return next;
              })}
              jump={jump} select={select} act={task => void act(task, row.id)}
              onUpdate={state => void act(() => work.update(state, [row.id], title))}
              onRemove={() => void act(() => work.update('deleted', [row.id]))} />;
          })}
        </ul> : term || history ? <p className="py-6 text-body text-[var(--td-text-color-secondary)]" role="status">
          {term ? t('attention.noMatches') : t('attention.emptyHistory')}</p> : ready && !issues.length && <WorkActivityMap />}
      </div>
    </div>
  </section>;
}
