import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, Lightbulb } from 'lucide-react';
import { assistantTaskGroup } from '../../shared/assistant-tasks';
import type { ChildNode } from '../../shared/child-chats';
import { useTranslation } from '../i18n';
import { desktopMonitor } from '../monitor/bridge';
import type { RegisteredAgent } from '../types';
import { ActivityAvatar } from './ActivityAvatar';
import { AgentAvatar } from './AgentAvatar';
import { useLearningBadge } from './AssistantLearning';
import { assistantAttention, type AssistantInbox } from './WorkInbox';

export function useAssistantPresence(inbox: AssistantInbox, nodes: ChildNode[], running: number,
  enabled: boolean, viewing: boolean, controller?: string) {
  const [monitoring, setMonitoring] = useState(false);
  useEffect(() => {
    if (!desktopMonitor?.assistant) return;
    let active = true;
    void desktopMonitor.get().then(value => { if (active) setMonitoring(value); }).catch(() => {});
    const off = desktopMonitor.subscribe(setMonitoring);
    return () => { active = false; off(); };
  }, []);
  const offer = useLearningBadge(running, enabled, viewing, monitoring);
  const { pending, ready, history } = inbox;
  const tasks = useMemo(() => nodes.filter(node => node.kind === 'delegated'), [nodes]);
  const { events, phase } = useMemo(() => assistantAttention({ pending, ready, history }, tasks),
    [pending, ready, history, tasks]);
  const active = useMemo(() => tasks.filter(task => task.status === 'running' || task.status === 'starting'), [tasks]);
  const members = new Set(active.map(item=>item.agentId).filter(Boolean)).size;
  const delegates = useMemo(() => {
    // A member can have several parallel tasks. Keep its place and animate it
    // while at least one of those tasks is actually working.
    const phases = new Map<string, 'running' | 'approval' | 'question'>();
    const visible = new Set(assistantTaskGroup(tasks,controller).map(task=>task.id));
    for (const task of active) {
      if (!visible.has(task.id)) continue;
      if (task.agentId && phases.get(task.agentId) !== 'running') {
        phases.set(task.agentId, task.waiting ?? 'running');
      }
    }
    return Array.from(phases, ([id, phase]) => ({ id, phase }))
      .sort((a, b) => Number(b.phase === 'running') - Number(a.phase === 'running'));
  }, [active,tasks,controller]);

  // Only celebrate observed completions. An initial list of old results is not a new delivery.
  const previous = useRef<ChildNode[]>([]);
  const [delivered, setDelivered] = useState(false);
  useEffect(() => {
    const prior = previous.current;
    previous.current = active;
    if (active.length) { setDelivered(false); return; }
    if (prior.length && !document.hidden &&
        prior.every(before => tasks.some(task => task.id === before.id && task.status === 'finished'))) {
      setDelivered(true);
    }
  }, [tasks, active]);
  useEffect(() => {
    if (!delivered) return;
    const timer = window.setTimeout(() => setDelivered(false), 2400);
    return () => window.clearTimeout(timer);
  }, [delivered]);
  useEffect(() => {
    desktopMonitor?.assistant?.(!!offer, !!phase && phase !== 'failed');
  }, [offer, phase, monitoring]);
  return { offer, members, delegates, delivered, count: events.size, phase };
}

export type AssistantPresence = ReturnType<typeof useAssistantPresence>;

export function AssistantDelegates({ delegates, controller, getAgent }: {
  delegates: AssistantPresence['delegates'];
  controller?: string;
  getAgent: (id: string) => RegisteredAgent | undefined;
}) {
  const en = useTranslation().locale === 'en';
  const labels = en ? { running: 'is working', approval: 'needs approval', question: 'is waiting for a reply' }
    : { running: '正在执行任务', approval: '正在等待审批', question: '正在等待答复' };
  const members = delegates.filter(({ id }) => id !== controller).map(({ id, phase }) => {
    const agent = getAgent(id);
    const name = agent?.name ?? id;
    return { id, phase, agent, name, label: `${name} ${labels[phase]}` };
  });
  if (!members.length) return null;
  const summary = members.map(member => member.label).join(en ? ', ' : '，');
  return <span data-assistant-delegates="" data-working={members.some(member => member.phase === 'running') || undefined}
    className="inline-flex shrink-0 items-center gap-2.5 text-caption" role="status" title={summary}>
    <span className="sr-only">{summary}</span>
    <span className="assistant-handoff-dots" aria-hidden="true"><i /><i /><i /></span>
    {members.slice(0, 3).map(({ id, phase, agent, name, label }) =>
      <span key={id} data-assistant-delegate={id} className="inline-flex" aria-hidden="true" title={label}>
        <ActivityAvatar phase={phase}>
          <AgentAvatar id={id} name={name} icon={agent?.icon} src={agent?.logoUrl}
            color={agent?.color} tileSize={18} showTooltip={false} />
        </ActivityAvatar>
      </span>)}
    {members.length > 3 && <span data-more-delegates="" aria-hidden="true">+{members.length - 3}</span>}
    {members.length > 1 && <span data-compact-delegates="" aria-hidden="true">+{members.length - 1}</span>}
  </span>;
}

export function AssistantPreview({ state }: { state: AssistantPresence }) {
  const en = useTranslation().locale === 'en';
  const { count, phase, members, delivered } = state;
  let text: string;
  if (phase === 'failed') text = en ? 'Work needs attention' : '有任务遇到了阻碍';
  else if (count > 1) text = en ? `${count} items need your attention` : `有 ${count} 件事等你处理`;
  else if (phase === 'approval') text = en ? 'Waiting for your approval' : '有一项工作等你确认';
  else if (phase === 'question') text = en ? 'A member has a question' : '有个问题想请你回答';
  else if (count) text = en ? 'One item needs your attention' : '有一件事需要你处理';
  else if (members > 1) text = en ? `Coordinating ${members} agents…` : `正在协调 ${members} 位成员…`;
  else if (members) text = en ? 'Following up on delegated work…' : '正在跟进委派的任务…';
  else if (delivered) text = en ? 'Delegated results are in' : '委派的任务有结果了';
  else if (state.offer?.startsWith('day:')) text = en ? 'Your daily brief is ready' : '今日简报有更新';
  else text = en ? 'I have a suggestion for you' : '想到一件可以帮你的事';
  return <span className="truncate text-caption" role="status"
    data-assistant-preview={phase ?? (members ? 'coordinating' : delivered ? 'finished' : 'suggestion')}
    data-assistant-pending={count || undefined}>{text}</span>;
}

let lastLit: string | undefined;
export function AssistantIdea({ id }: { id: string }) {
  const en = useTranslation().locale === 'en';
  const day = id.startsWith('day:');
  const label = day ? (en ? 'Daily brief' : '今日简报') : (en ? 'New suggestion' : '新建议');
  const [light] = useState(() => lastLit !== id && !document.activeElement?.matches('textarea, input, [contenteditable=true]'));
  useEffect(() => { lastLit = id; }, [id]);
  return <span data-learning-badge="" data-light={light || undefined} className="shrink-0 self-center" role="img" aria-label={label}>
    {day ? <CalendarDays size={14} aria-hidden="true"/> : <Lightbulb size={14} aria-hidden="true" />}
  </span>;
}
