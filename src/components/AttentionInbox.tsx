import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { CircleAlert, Clock3, GitPullRequest, Inbox, CirclePause, MessageCircleQuestion, MessagesSquare, MessageSquare,
  ChevronRight, RefreshCw, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { Popconfirm } from 'tdesign-react';
import { GuestNotice } from './GuestSharing';
import type { ResearchAttentionItem } from '../../shared/research-queue';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { refreshFleet } from '../fleet';
import { useOverflowY } from '../hooks/useOverflowY';
import { CompactButton } from './CompactButton';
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
  approval: ['等待审批', 'Approval requested'], decision: ['等待决定', 'Decision needed'],
  failed: ['执行失败', 'Failed'], interrupted: ['已中断', 'Interrupted'],
  question: ['成员提问', 'Question'], queue: ['队列已暂停', 'Queue paused'],
  pr: ['有更新', 'Updated'], research: ['等待答复', 'Awaiting reply'],
  schedule: ['执行失败', 'Failed'], record: ['已处理', 'Handled'],
};
const icons = { approval: ShieldCheck, decision: MessageCircleQuestion, failed: MessageSquare,
  interrupted: MessageSquare, question: MessageCircleQuestion, queue: CirclePause,
  pr: GitPullRequest, research: MessagesSquare, schedule: Clock3, record: Inbox };
const kindOf = (row: InboxRow) => row.type === 'notice' ? row.item.kind : row.type === 'record' ? row.kind : row.type;
const outcomes: Partial<Record<keyof typeof icons, [string, string]>> = {
  approval: ['审批已处理', 'Request handled'], question: ['已答复', 'Answered'],
  research: ['已答复', 'Answered'], decision: ['已答复', 'Answered'], pr: ['已读', 'Read'],
};
const hostOf = (row: InboxRow) => row.type === 'schedule' && row.machine.hostId ? row.machine.hostName : row.host?.name;

function InboxItem({ row, title, onRemove, onUpdate, busy, act, ...actions }: InboxActions & {
  row: InboxRow;
  title: string;
  onRemove: () => void;
  onUpdate: (state: 'ignored' | 'restore') => void;
  busy: boolean;
  act: (task: () => Promise<void>) => void;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const [expanded, setExpanded] = useState(false);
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
  const day = date && (date.toDateString() === new Date().toDateString() ? (en ? 'Today' : '今天') :
    date.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) }));
  const time = date && date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const run = row.type === 'schedule' ? row.item.run : undefined;
  const step = run?.steps && run.steps.length > 1 ? run.steps.findIndex(entry => entry.status === 'error') + 1 : 0;
  const failed = !row.done && (kind === 'failed' || run?.status === 'error');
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
      <button type="button" className="inbox-summary" data-inbox-toggle aria-expanded={expanded} aria-controls={detailId}
        title={label} onClick={() => setExpanded(!expanded)}>{left}</button>
      <div className="inbox-end" data-has-date={!!date}>
        {date && <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}
          className="text-secondary tabular-nums">{day} {time}</time>}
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
      {date && row.type !== 'schedule' && <p className="text-secondary text-[var(--td-text-color-secondary)]">{date.toLocaleString(locale)}</p>}
      {machine && row.type !== 'schedule' && <p className="text-secondary text-[var(--td-text-color-secondary)]">{machine}</p>}
      {row.ignored && <p className="text-secondary text-[var(--td-text-color-secondary)]">{t('attention.ignoreHint')}</p>}
      {canRestore && <button type="button" className="tc-btn-secondary w-fit" disabled={busy}
        onClick={() => onUpdate('restore')}>{t('attention.restore')}</button>}
      <WorkInboxDetail {...actions} row={row} title={title} busy={busy} act={act} />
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
  const rows = history ? work.history : work.pending;
  const visible = !term ? rows : rows.filter(row =>
    [titleOf(row), hostOf(row), row.type === 'schedule' && row.item.run.error,
      row.type === 'notice' && row.item.detail, row.type === 'research' && row.item.sessionTitle]
      .some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(term)));
  const today = new Date().toDateString();
  const handled = work.history.filter(row => !row.ignored && new Date(row.at).toDateString() === today).length;
  const issues = history ? [] : [...work.hosts.filter(h => h.error).map(h => h.hostName + ' ' + h.error),
    ...work.workspaces.filter(h => h.error).map(h => h.name + ' ' + h.error)];

  async function act(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError('');
    try { await task(); }
    catch (cause) { setError((cause as Error).message || t('attention.submitFailed')); }
    finally { pending.current = false; setBusy(false); }
  }
  function changeTab(next: boolean) {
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
        {history && work.history.length > 0 && !term && <Popconfirm placement="bottom-right"
          content={t('attention.clearConfirm')} confirmBtn={t('attention.clear')} cancelBtn={t('attention.answerCancel')}
          onVisibleChange={open => { if (open) clearIds.current = work.history.map(row => row.id); }}
          onConfirm={() => void act(() => work.update('deleted', clearIds.current))}>
          <CompactButton variant="text" theme="default" disabled={busy} icon={<Trash2 size={14} />}>{t('attention.clear')}</CompactButton>
        </Popconfirm>}
      </div>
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
            return <InboxItem {...actions} key={row.id} row={row} title={title} busy={busy} act={act}
              onUpdate={state => void act(() => work.update(state, [row.id], title))}
              onRemove={() => void act(() => work.update('deleted', [row.id]))} />;
          })}
        </ul> : term || history ? <p className="py-6 text-body text-[var(--td-text-color-secondary)]" role="status">
          {term ? t('attention.noMatches') : t('attention.emptyHistory')}</p> : ready && !issues.length && <WorkActivityMap />}
      </div>
    </div>
  </section>;
}
