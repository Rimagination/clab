import { modelName } from '../modelPresentation';
import { Link } from 'react-router-dom';
import type { AssistantTask } from '../../shared/assistant-tasks';
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  ArrowDownWideNarrow, ArrowRight, ArrowUpWideNarrow, ChevronRight, CircleCheck,
  CirclePause, CircleAlert, ListFilter, Search, UserRound, UsersRound, X,
} from 'lucide-react';
import type { CommunicationEvent, CommunicationTimeline as Timeline } from '../../shared/agent-messages';
import { api } from '../api';
import { useAgentRemarks } from '../agentRemarks';
import { useOverflowY } from '../hooks/useOverflowY';
import { useTranslation } from '../i18n';
import type { RegisteredAgent } from '../types';
import { AgentAvatar } from './AgentAvatar';
import { CompactButton } from './CompactButton';
import './communication-timeline.css';

const labels = {
  zh: {
    start: '发起', dispatch: '派发', handoff: '接力', question: '提问', answer: '答复', transfer: '转交',
    delivery: '交付', confirm: '验收通过', reject: '验收未通过', report: '汇报', done: '本轮结束',
    stopped: '已停止', failed: '未完成', pending: '待复核', review: '送审', summary: '请求汇总',
  },
  en: {
    start: 'Request', dispatch: 'Dispatch', handoff: 'Handoff', question: 'Question', answer: 'Answer',
    transfer: 'Reassign', delivery: 'Delivery', confirm: 'Accepted', reject: 'Needs revision',
    report: 'Report', done: 'Round ended', stopped: 'Stopped', failed: 'Incomplete',
    pending: 'Review needed', review: 'Review', summary: 'Summarize',
  },
};

const filters = [
  ['dispatch', 'handoff', 'transfer', 'review', 'summary'], ['question', 'answer'], ['report', 'delivery'],
  ['confirm', 'reject'], ['failed', 'stopped'],
];
const stateText = {
  delivered: ['已送达，等待回复', 'Delivered, awaiting reply'], starting: ['启动中', 'Starting'],
  paused: ['已暂停', 'Paused'], unanswered: ['未收到回复', 'No reply'],
  sent: ['已派发', 'Sent'], waiting: ['等待回复', 'Waiting'], answered: ['已答复', 'Answered'],
  finished: ['已完成', 'Completed'], failed: ['失败', 'Failed'], stopped: ['已停止', 'Stopped'],
  running: ['运行中', 'Running'], queued: ['排队中', 'Queued'],
};

export function DelegationTimeline({ tasks, communications, open }: { tasks: AssistantTask[]; communications?: CommunicationEvent[]; open: (id: string, message?: string) => void }) {
  const snapshot = useMemo(() => {
    const events: CommunicationEvent[] = [...(communications ?? [])];
    for (const task of tasks) {
      if (!task.requestedAt) continue;
      const from = tasks.find(parent => parent.id === task.parentId)?.agentId ?? 'clab-assistant';
      const state = task.waiting ? 'waiting' : task.status === 'interrupted' ? 'failed'
        : task.status === 'idle' ? 'sent' : task.status;
      const request: CommunicationEvent = { id: task.id, from, to: task.agentId, childId: task.id,
        kind: 'dispatch', state, at: task.requestedAt, text: task.prompt || task.title,
        originId: task.requestId, resultId: task.resultId, tokens: task.tokens, durationMs: task.elapsedMs };
      events.push(request);
      if (task.resultAt && task.resultId) {
        request.relatedId = task.id + '/reply';
        events.push({ ...request, id: request.relatedId, relatedId: request.id, from: task.agentId, to: from,
          kind: state === 'failed' ? 'failed' : state === 'stopped' ? 'stopped' : 'report', at: task.resultAt, text: task.title });
      }
    }
    events.sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
    return { events, truncated: false, revision: '' };
  }, [tasks, communications]);
  return <CommunicationTimeline sessionId="" agents={[]} tasks={tasks} snapshot={snapshot} open={open} running={false} />;
}

interface Props {
  tasks?: AssistantTask[];
  snapshot?: Timeline;
  open?: (id: string, message?: string) => void;
  sessionId: string;
  agents: RegisteredAgent[];
  running: boolean;
  latestMessageId?: string;
}

function useTimeline({ sessionId, running, latestMessageId }: Props) {
  const [data, setData] = useState<Timeline>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const params = new URLSearchParams({ sessionId });
    let timer: number | undefined;
    let pending = false;
    async function refresh() {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const response = await api.get('/api/agent-messages/timeline?' + params, { signal });
        if (!response.ok) throw new Error();
        if (response.status !== 204) {
          const result: Timeline = await response.json();
          if (signal.aborted) return;
          params.set('revision', result.revision);
          setData(result);
        }
        if (!signal.aborted) setFailed(false);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        pending = false;
        if (!signal.aborted && running && !document.hidden) timer = window.setTimeout(refresh, 2000);
      }
    }
    const resume = () => {
      window.clearTimeout(timer);
      void refresh();
    };
    void refresh();
    document.addEventListener('visibilitychange', resume);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [sessionId, running, latestMessageId, attempt]);
  return { data, failed, retry: () => setAttempt(n => n + 1) };
}

type Participant = { id: string; name: string; agent?: RegisteredAgent; lane: number };

function Portrait({ person }: { person: Participant }) {
  if (person.id === 'group') return <UsersRound size={16} strokeWidth={1.75} />;
  if (person.id === 'user') return <UserRound size={16} strokeWidth={1.75} />;
  const { agent, id, name } = person;
  return <AgentAvatar id={id} name={name} icon={agent?.icon} color={agent?.color}
    src={agent?.logoUrl} tileSize={16} noTile showTooltip={false} />;
}

const maxLanes = 3;
const position = (lane: number) => 'calc(14px + ' + lane + ' * var(--lane-width))';

function Branch({ from, to, kind, shared }: {
  from: Participant; to: Participant; kind: CommunicationEvent['kind']; shared: boolean;
}) {
  const start = from.lane;
  const end = to.lane;
  if (start === end && !start) {
    const Icon = kind === 'start' ? UserRound : kind === 'done' ? CircleCheck
      : kind === 'stopped' || kind === 'pending' ? CirclePause : CircleAlert;
    return <span className="ct-node" style={{ left: position(0) }}><Icon size={16} strokeWidth={1.75} /></span>;
  }
  // Two participants sharing the overflow lane still get distinct, ordered endpoints.
  const node = (person: Participant, source: boolean) => (
    <span data-party={person.lane ? person.id : undefined} className={'ct-node' + (person.lane ? '' : source ? ' ct-source' : ' ct-target')}
      style={{ left: position(person.lane), top: source ? '25%' : '75%' }}>
      {person.lane > 0 && <Portrait person={person} />}
    </span>
  );
  return <>
    {start !== end && <span className="ct-branch" data-reverse={start > end}
      data-shared={shared && Math.max(start, end) === maxLanes}
      style={{ left: position(Math.min(start, end)), width: 'calc(' + Math.abs(start - end) + ' * var(--lane-width))' }}>
      <ChevronRight size={14} strokeWidth={2} />
    </span>}
    {node(from, true)}
    {node(to, false)}
  </>;
}

function Party({ person, model, select }: { person: Participant; model?: string; select: (id: string) => void }) {
  return <span className="min-w-0 flex-1">
    <button className="flex min-h-8 items-center gap-1.5 font-medium hover:underline" onClick={() => select(person.id)}><Portrait person={person} />{person.name}</button>
    {model && <span className="mt-1 block font-mono text-secondary text-[var(--td-text-color-secondary)]" title={model}>{modelName(model)}</span>}
  </span>;
}

export const CommunicationTimeline = memo(function CommunicationTimeline(props: Props) {
  const { locale, t } = useTranslation();
  const zh = locale === 'zh';
  const { data: remote, failed, retry } = useTimeline(props);
  const data = props.snapshot ?? remote;
  const [personId, setPerson] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [category, setCategory] = useState(-1);
  const filtering = !!personId || category >= 0;
  const remarks = useAgentRemarks();
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [descending, setDescending] = useState(false);
  const [selected, setSelected] = useState('');
  const [following, setFollowing] = useState(true);
  const { ref, el, overflowing } = useOverflowY<HTMLDivElement>();
  const searchButton = useRef<HTMLButtonElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const filter = query.toLocaleLowerCase().trim();
  const { rows, lanes, extra, focused } = useMemo(() => {
    const people = new Map<string, Participant>();
    const registry = new Map(props.agents.map(agent => [agent.id, agent]));
    let count = 0;
    function participant(id: string) {
      const existing = people.get(id);
      if (existing) return existing;
      const agent = registry.get(id);
      const name = id === 'group' ? (zh ? '群聊' : 'Group') : id === 'user' ? (zh ? '我' : 'Me')
        : id === 'clab-assistant' ? (zh ? '我的助理' : 'My assistant') : remarks[id] || agent?.name || props.tasks?.find(task => task.agentId === id)?.agentName || id;
      const lane = id === 'group' || id === 'user' ? 0 : Math.min(++count, maxLanes);
      const person = { id, name, agent, lane };
      people.set(id, person);
      return person;
    }
    const date = new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en', { dateStyle: 'long' });
    const time = new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en', { timeStyle: 'medium', hourCycle: 'h23' });
    const rows = (data?.events ?? []).map(event => {
      const at = new Date(event.at);
      return { event, from: participant(event.from), to: participant(event.to), label: labels[locale][event.kind],
        date: date.format(at), time: time.format(at) };
    }).filter(({ event }) => category < 0 || filters[category].includes(event.kind))
      .filter(({ event, label, from, to, date, time }) => !filter ||
      [label, from.name, to.name, event.from, event.to, event.fromModel, event.toModel, event.text, date, time]
        .some(value => value?.toLocaleLowerCase().includes(filter)));
    if (descending) rows.reverse();
    const lanes = Array.from({ length: Math.min(count, maxLanes) + 1 }, (_, lane) => ({ lane, first: rows.length, last: -1 }));
    rows.forEach(({ from, to }, i) => {
      for (const index of [0, from.lane, to.lane]) {
        lanes[index].first = Math.min(lanes[index].first, i);
        lanes[index].last = i;
      }
    });
    return { rows, lanes, focused: people.get(personId), extra: Math.max(0, count - maxLanes) };
  }, [data, descending, filter, locale, props.agents, props.tasks, remarks, zh, category, personId]);

  const live = following && !selected && !filter && !filtering;
  useLayoutEffect(() => {
    if (el && live) el.scrollTop = descending ? 0 : el.scrollHeight;
  }, [el, live, descending, data, searching]);
  useLayoutEffect(() => {
    if (el && filter) el.scrollTop = 0;
  }, [el, filter, descending]);
  useLayoutEffect(() => {
    if (selected) detail.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  function closeSearch() {
    setSearching(false);
    setQuery('');
    searchButton.current?.focus();
  }
  function focusPerson(id: string) {
    setPerson(personId === id ? '' : id);
  }
  function goLive() {
    setPerson('');
    setCategory(-1);
    setFilterOpen(false);
    setSelected('');
    setQuery('');
    setSearching(false);
    setFollowing(true);
  }
  const searchLabel = zh ? '搜索通信记录' : 'Search timeline';
  const sortLabel = descending ? (zh ? '按时间升序' : 'Oldest first') : (zh ? '按时间降序' : 'Newest first');
  const Sort = descending ? ArrowUpWideNarrow : ArrowDownWideNarrow;
  const total = data?.events.length ?? 0;
  return <section id={props.snapshot ? undefined : "group-timeline"} role={props.snapshot ? "region" : "tabpanel"} aria-label={t('groupSettings.timeline')}
    className="ct-panel flex min-h-0 flex-1 flex-col">
    <div className="flex shrink-0 flex-wrap items-center gap-1 px-2 pb-1">
      <span className="mr-auto pl-1 text-secondary tabular-nums text-[var(--td-text-color-secondary)]">
        {data?.truncated && (zh ? '近期 ' : 'Recent ')}
        {data && <>{filter || category >= 0 ? rows.length + '/' : ''}{total}{zh ? ' 条记录' : total === 1 ? ' event' : ' events'}</>}
      </span>
      {!live && <CompactButton variant="text" onClick={goLive}>{zh ? '返回实时' : 'Go live'}</CompactButton>}
      <button type="button" className="tc-icon-btn h-8 w-8" aria-expanded={filterOpen}
        onClick={() => setFilterOpen(!filterOpen)} title={zh ? '筛选事件' : 'Filter events'} aria-label={zh ? '筛选事件' : 'Filter events'}>
        <ListFilter size={16} strokeWidth={1.75} />
      </button>
      <button ref={searchButton} type="button" className="tc-icon-btn h-8 w-8" aria-expanded={searching}
        aria-label={searchLabel} title={searchLabel} onClick={() => searching ? closeSearch() : setSearching(true)}>
        <Search size={16} />
      </button>
      <button type="button" className="tc-icon-btn h-8 w-8" aria-label={sortLabel} title={sortLabel}
        onClick={() => { setDescending(value => !value); setSelected(''); setFollowing(true); }}>
        <Sort size={16} />
      </button>
    </div>
    {(filterOpen || category >= 0 || focused) && <div className="flex flex-wrap gap-1 px-2 pb-2">
      {focused && <CompactButton variant="outline" onClick={() => setPerson('')}>{focused.name} ×</CompactButton>}
      {(filterOpen || category >= 0) && (zh ? ['派发', '问答', '汇报', '验收', '异常'] : ['Tasks', 'Q&A', 'Reports', 'Review', 'Issues']).map((name,i) =>
        <button key={name} className="tc-pane-button tc-pane-button--label" aria-pressed={category === i}
          onClick={() => { setCategory(category === i ? -1 : i); setSelected(''); el?.scrollTo(0,0); }}>{name}</button>)}
    </div>}
    {searching && <div className="flex shrink-0 items-center gap-1 px-2 pb-2">
      <input type="search" autoFocus aria-label={searchLabel} value={query} className="tc-input h-8 min-w-0 flex-1 px-2 text-body"
        placeholder={zh ? '搜索成员、事件或内容' : 'Member, event or text'}
        onChange={e => { setQuery(e.target.value); setSelected(''); setFollowing(true); }}
        onKeyDown={e => {
          if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
          e.preventDefault();
          closeSearch();
        }} />
      <button type="button" className="tc-icon-btn h-8 w-8" title={zh ? '关闭搜索' : 'Close search'}
        aria-label={zh ? '关闭搜索' : 'Close search'} onClick={closeSearch}><X size={16} /></button>
    </div>}
    {failed && <div role="alert" className="flex flex-wrap items-center justify-between px-3 py-2 text-secondary">
      {zh ? '通信记录更新失败' : 'Could not load events'}
      <CompactButton variant="outline" onClick={retry}>{zh ? '重试' : 'Retry'}</CompactButton>
    </div>}
    <div ref={ref} className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto overscroll-contain px-2"
      data-fade={overflowing ? '1' : undefined}
      onScroll={e => {
        if (selected || filter || filtering) return;
        const { scrollTop, clientHeight, scrollHeight } = e.currentTarget;
        setFollowing((descending ? scrollTop : scrollHeight - scrollTop - clientHeight) <= 12);
      }}>
      {!failed && !rows.length && <p role="status" className="px-2 py-6 text-center text-body text-[var(--td-text-color-secondary)]">
        {!data ? (zh ? '正在加载…' : 'Loading…') : filter || filtering ? (zh ? '没有匹配的通信记录' : 'No matching events')
          : (zh ? '暂无通信记录' : 'No events yet')}
      </p>}
      {data?.truncated && !filter && <p className="tc-hint px-1 py-2">{zh ? '仅显示最近 500 条记录中的可见通信' : 'Showing visible events from the last 500 records'}</p>}
      <ol style={{ '--lanes': lanes.length - 1 } as CSSProperties}>
        {rows.map(({ event, from, to, label, date, time }, i) => {
          const active = event.id === selected;
          const same = from.id === to.id;
          const day = date !== rows[i - 1]?.date;
          const who = same ? '' : from.id === 'group' ? to.name : to.id === 'group' ? from.name : from.name + ' → ' + to.name;
          const route = same ? from.name : from.name + ' → ' + to.name;
          return <Fragment key={event.id}>
            {day && <li role="presentation" className="ct-day text-secondary text-[var(--td-text-color-secondary)]">
              <span className="ct-node" style={{ left: position(0) }}><UsersRound size={14} strokeWidth={1.75} /></span>
              {extra > 0 && <span className="ct-node" style={{ left: position(maxLanes) }}
                title={zh ? '更多成员共用此列' : 'Shared lane for more members'}>+{extra}</span>}
              {date}
            </li>}
            <li className="relative" data-communication={event.kind}
              data-highlight={personId ? personId === from.id || personId === to.id : undefined}>
              <button type="button" className={'ct-row tc-list-item' + (active ? ' is-active' : '')}
                aria-label={[label, route, time].join(' ')} aria-expanded={active}
                onClick={e => {
                  const id = (e.target as HTMLElement).closest<HTMLElement>('[data-party]')?.dataset.party;
                  if (id) focusPerson(id);
                  else setSelected(active ? '' : event.id);
                }}>
                <span className="ct-graph" aria-hidden="true">
                  {lanes.map(({ lane, first, last }) => i >= first && i <= last && <span key={lane}
                    className="ct-line" data-main={lane === 0} data-shared={!!extra && lane === maxLanes}
                    style={{ left: position(lane), top: !lane ? 0 : i === first ? (from.lane === lane ? '25%' : '75%') : 0,
                      bottom: i === last ? (to.lane === lane ? '25%' : '75%') : 0 }} />)}
                  <Branch from={from} to={to} kind={event.kind} shared={!!extra} />
                </span>
                <span className="min-w-0 flex-1 text-left">
                  <span className="flex flex-wrap items-center justify-between gap-x-1">
                    <span className="text-body font-semibold">{label}</span>
                    <time className="font-mono text-secondary tabular-nums text-[var(--td-text-color-secondary)]"
                      dateTime={event.at}>{time}</time>
                  </span>
                  {who && <span className="block truncate text-secondary text-[var(--td-text-color-secondary)]">{who}</span>}
                </span>
              </button>
              {active && <div ref={detail} className="tc-card my-1 p-3 text-body [overflow-wrap:anywhere]" data-communication-detail>
                <div className="flex items-start gap-2">
                  <Party select={focusPerson} person={from} model={event.fromModel} />
                  {!same && <><ArrowRight className="mt-0.5 shrink-0" size={16} strokeWidth={1.75} aria-hidden="true" />
                    <Party select={focusPerson} person={to} model={event.toModel} /></>}
                </div>
                {event.score !== undefined && <p className="mt-2 text-secondary">{event.score}/100</p>}
                <p className="mt-2 whitespace-pre-wrap">{event.text || label}</p>
                <div className="mt-2 flex flex-wrap gap-x-3 text-secondary text-[var(--td-text-color-secondary)]">
                  {event.state && <span>{stateText[event.state][zh ? 0 : 1]}</span>}
                  {event.durationMs != null && <span>{(event.durationMs / 1000).toLocaleString(locale, { maximumFractionDigits: 1 })}{zh ? ' 秒' : 's'}</span>}
                  {event.tokens != null && <span>{event.tokens.toLocaleString(locale)} Tokens</span>}
                </div>
                {!!event.files?.length && <p className="mt-1 text-secondary">{event.files.join(zh ? '、' : ', ')}</p>}
                <div className="mt-1 flex flex-wrap items-center gap-2 text-secondary">
                  {([['originId', zh ? '查看原文' : 'Original'], ['resultId', zh ? '查看结果' : 'Result']] as const).map(([field, name]) => event[field] &&
                    (event.childId ? <CompactButton key={field} variant="text" onClick={() => props.open?.(event.childId!, event[field])}>{name}</CompactButton>
                      : <Link key={field} className="tc-btn-secondary no-underline" to={{ search: location.search, hash: '#msg-' + encodeURIComponent(event[field]) }}>{name}</Link>))}
                  {event.childId && <CompactButton variant="text" onClick={() => props.open?.(event.childId!)}>{zh ? '打开子对话' : 'Open chat'}</CompactButton>}
                  {event.relatedId && <CompactButton variant="text" onClick={() => {
                    setQuery(''); setCategory(-1); setSelected(event.relatedId!);
                  }}>{event.kind === 'question' ? (zh ? '定位答复' : 'Go to answer') : (zh ? '关联记录' : 'Related event')}</CompactButton>}
                </div>
              </div>}
            </li>
          </Fragment>;
        })}
      </ol>
    </div>
  </section>;
});
