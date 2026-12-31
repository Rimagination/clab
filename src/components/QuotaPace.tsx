import { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChartNoAxesColumn } from 'lucide-react';
import { applicableWindows, type AgentQuotaGroup, type QuotaWindow } from '../../shared/agent-quota';
import { QuotaHistory } from '../../shared/quota-pace';
import { useTranslation } from '../i18n';
import { agentEntryAction, type RegisteredAgent } from '../types';
import { api } from '../api';
import { readSseStream } from '../lib/sse-parse';
import { subscribeCredentialChanges } from '../lib/credentialEvents';

const history = new QuotaHistory();
const current = new Map<string, AgentQuotaGroup>();
const listeners = new Set<() => void>();
let revision = 0;
let timer: number | undefined;
let pending: AbortController | undefined;
let nextCheck = 0;
function changed() { revision++; for (const notify of listeners) notify(); }

// Settings may be open when no chat component is mounted.
subscribeCredentialChanges(() => {
  pending?.abort();
  pending = undefined;
  nextCheck = 0;
  current.clear();
  changed();
  if (listeners.size) void tick();
});

export function recordQuota(group: AgentQuotaGroup) {
  if (group.active === false) return;
  history.record(group);
  for (const [id, old] of current) {
    if (old.id === group.id && !group.agentIds.includes(id)) current.delete(id);
  }
  for (const id of group.agentIds) {
    const previous = current.get(id);
    if (previous && Date.parse(previous.checkedAt) > Date.parse(group.checkedAt)) continue;
    if (group.reading.state === 'available') current.set(id, group);
    else current.delete(id);
  }
  changed();
}

async function tick() {
  if (document.hidden) return;
  changed();
  if (pending || Date.now() < nextCheck || location.pathname.startsWith('/insights')) return;
  nextCheck = Date.now() + 60000;
  const ctrl = new AbortController();
  pending = ctrl;
  try {
    const res = await api.get('/api/metrics/quotas?stream=1&passive=1',{signal:ctrl.signal});
    if (!res.ok) return;
    const observed = new Set<string>();
    const apply = (g: AgentQuotaGroup) => {
      if (ctrl.signal.aborted) return;
      g.agentIds.forEach(id => observed.add(id));
      recordQuota(g);
    };
    if (res.headers.get('content-type')?.includes('text/event-stream')) {
      let complete = false;
      await readSseStream(res,(e: {group?:AgentQuotaGroup;done?:boolean}) => {
        if (e.group) apply(e.group);
        if (e.done) complete = true;
      });
      if (!complete) return;
    } else {
      const data = await res.json();
      if (!Array.isArray(data.groups)) return;
      data.groups.forEach(apply);
    }
    if (!ctrl.signal.aborted) {
      for (const id of current.keys()) if (!observed.has(id)) current.delete(id);
      changed();
    }
  } catch { /* Keep only the previously dated snapshot until it expires. */ }
  finally { if (pending === ctrl) pending = undefined; }
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    timer = window.setInterval(tick, 60000);
    document.addEventListener('visibilitychange',tick);
    void tick();
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',tick);
      if (pending) { pending.abort(); pending = undefined; nextCheck = 0; }
    }
  };
}
const version = () => revision;
const useLiveQuota = () => useSyncExternalStore(subscribe,version,version);

function duration(minutes: number, en: boolean) {
  const rounded = Math.max(1, Math.round(minutes));
  const h = Math.floor(rounded / 60);
  return (h ? h + (en ? 'h ' : ' 小时 ') : '') + (rounded % 60 ? (rounded % 60) + (en ? 'm' : ' 分钟') : '');
}

export function UntilReset({ item }: { item: QuotaWindow }) {
  const en = useTranslation().locale === 'en';
  const end = item.resetsAt && Date.parse(item.resetsAt);
  if (!end || end <= Date.now()) return null;
  return <span className="quota-muted block">{en ? 'In ' : '还有 '}{duration((end - Date.now()) / 60000, en)}</span>;
}

export function QuotaPace({ item, compact }: { item: QuotaWindow; compact?: boolean }) {
  const en = useTranslation().locale === 'en';
  const pace = history.get(item);
  if (!pace || pace.reset <= Date.now()) return null;
  if (pace.checked < Date.now() - 15 * 60000) return <span className="quota-muted block">{en ? 'Refresh for an estimate' : '刷新后重新估算'}</span>;
  const estimate = !pace.remaining ? (en ? 'Depleted' : '额度已用尽')
    : !pace.perHour ? (en ? 'Sampling usage' : '消耗速度采样中')
    : (en ? 'About ' : '预计可用 ') + duration(pace.minutesLeft!, en);
  return <span className="quota-pace text-secondary" data-risk={pace.risk}
    title={en ? 'Based on measured changes in this window over the last 30 minutes.' : '依据本周期近 30 分钟内的实测额度变化估算。'}>
    {compact && pace.risk && pace.remaining > 0 ? (en ? 'May run out before reset' : '可能在重置前用尽') : estimate}
    {!compact && pace.perHour && pace.remaining > 0 && <>
      <span>{pace.perHour.toLocaleString(undefined, { maximumFractionDigits: 2 })}{en ? ' pp/h' : ' 个百分点/小时'}</span>
      <span>{pace.risk ? (en ? 'May run out before reset' : '可能在重置前用尽') : (en ? 'On track until reset' : '预计可用至重置')}</span>
    </>}
  </span>;
}

function fresh(id?: string, model?: string) {
  const group = id && current.get(id);
  if (!group || group.reading.state !== 'available') return;
  const checked = Date.parse(group.checkedAt);
  if (!(checked > Date.now() - 180000)) return;
  const choices = applicableWindows(group,model);
  const window = choices.sort((a,b)=>Number(b.remainingPercent === 0) - Number(a.remainingPercent === 0)
    || Number(!!history.get(b)?.risk) - Number(!!history.get(a)?.risk)
    || a.remainingPercent-b.remainingPercent)[0];
  const balances = group.reading.pools.flatMap(p=>p.balance ? [p.balance] : []);
  if (!window && !balances.length) return;
  const pace = window && history.get(window);
  const risk = !!pace?.risk || window?.remainingPercent === 0 || !window && balances.every(b=>b.amount <= 0);
  const value = window ? (window.remainingPercent > 0 && window.remainingPercent < 0.1 ? '<0.1' : Number(window.remainingPercent.toFixed(1))) + '%'
    : balances.map(b=>b.currency+' '+b.amount.toLocaleString(undefined,{maximumFractionDigits:4})).join(' / ');
  return {group,checked,risk,value,reset:pace?.reset,window};
}

export function SidebarQuota({currentAgent,model}: {currentAgent?:string;model?:string}) {
  useLiveQuota();
  const en = useTranslation().locale === 'en';
  const navigate = useNavigate();
  const all = [...new Set(current.values())];
  const entries = all.flatMap(group=>{
    const active = !!currentAgent && group.agentIds.includes(currentAgent);
    const info = fresh(active ? currentAgent : group.agentIds[0],active ? model : undefined);
    if (!info) return [];
    return [{...info,active}];
  }).sort((a,b)=>Number(b.active)-Number(a.active) || Number(b.risk)-Number(a.risk)
    || (a.window?.remainingPercent ?? 101)-(b.window?.remainingPercent ?? 101));
  const first = entries[0];
  if (!first) return null;
  const title = entries.map(e=>e.group.accountLabel+' '+e.value+(e.reset ?
    (en ? ', resets in ' : '，距重置 ')+duration((e.reset-Date.now())/60000,en) : '')).join('\n');
  return <button type="button" className="tc-list-item mx-2 mb-2 flex min-h-9 shrink-0 items-center gap-2 px-3 text-secondary"
    data-quota-sidebar title={title} aria-label={title}
    onClick={()=>navigate('/insights?quota='+(first.group.kind === 'api' ? 'api' : 'agent'))}>
    <ChartNoAxesColumn size={16} aria-hidden="true" className="shrink-0" />
    <span className="min-w-0 flex-1 truncate text-left">{first.group.accountLabel}</span>
    <span className="max-w-[55%] truncate tabular-nums" style={{color:first.risk?'var(--td-warning-color-active)':undefined}}>{first.value}</span>
    {first.reset && <span className="shrink-0 text-caption text-[var(--td-text-color-secondary)]">
      {duration((first.reset-Date.now())/60000,en)}</span>}
  </button>;
}

export function QuotaHint({agentId,model,targets,members,memberModel,warningOnly}: {
  memberModel?: (id: string) => string | undefined;
  warningOnly?: boolean; agentId?: string; model?: string; targets?: RegisteredAgent[]; members?: RegisteredAgent[];
}) {
  useLiveQuota();
  const en = useTranslation().locale === 'en';
  const selected = targets?.find(agent=>fresh(agent.id,memberModel?.(agent.id))?.risk);
  const pace = selected ? fresh(selected.id,memberModel?.(selected.id)) : fresh(agentId,model);
  if (!pace || warningOnly && !pace.risk) return null;
  const other = pace.risk && (members ?? []).find(agent=>{
    const p = fresh(agent.id,memberModel?.(agent.id));
    return p && !p.risk && (p.group.accountId ?? p.group.id) !== (pace.group.accountId ?? pace.group.id) && agentEntryAction(agent) === 'chat'
      && agent.status.availability === 'ready' && !targets?.some(target=>target.id === agent.id);
  });
  const text = [
    selected && selected.name + ' ',
    pace.window ? (en ? 'Quota left ' : '剩余额度 ') : (en ? 'Balance ' : '账户余额 '),
    pace.value,
    pace.risk && (pace.window?.remainingPercent ? (en ? ', may run out before reset' : '，可能在重置前用尽') : (en ? ', depleted' : '，已用尽')),
    pace.reset && (en ? ', resets in ' : '，距重置 ') + duration((pace.reset-Date.now())/60000,en),
    other && (en ? '. Consider @' : '。可考虑改为 @') + other.name,
  ].filter(Boolean).join('');
  return <div className="tc-chat-column px-3 py-1 text-secondary" data-quota-hint
    style={{ color: pace.risk ? 'var(--td-warning-color-active)' : 'var(--td-text-color-secondary)' }}
    title={text + '\n' + pace.group.accountLabel + '  ' + new Date(pace.checked).toLocaleString()}>{text}</div>;
}
