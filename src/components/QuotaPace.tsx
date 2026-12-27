import { useEffect, useState } from 'react';
import type { AgentQuotaGroup, QuotaWindow } from '../../shared/agent-quota';
import { QuotaHistory, type Pace } from '../../shared/quota-pace';
import { useTranslation } from '../i18n';
import { agentEntryAction, type RegisteredAgent } from '../types';

const history = new QuotaHistory();
const current = new Map<string, Pace>();

export function recordQuota(group: AgentQuotaGroup) {
  history.record(group);
  const windows = group.reading.state === 'available' ? group.reading.pools.flatMap(pool => pool.windows) : [];
  const paces = windows.map(window => history.get(window)).filter((p): p is Pace => !!p)
    .sort((a, b) => Number(b.risk) - Number(a.risk) || a.remaining - b.remaining);
  for (const id of group.agentIds) {
    if (paces[0]) current.set(id, paces[0]);
    else current.delete(id);
  }
}

function duration(minutes: number, en: boolean) {
  const rounded = Math.max(1, Math.round(minutes));
  const h = Math.floor(rounded / 60);
  return (h ? h + (en ? 'h ' : ' 小时 ') : '') + (rounded % 60 ? (rounded % 60) + (en ? 'm' : ' 分钟') : '');
}

export function UntilReset({ item }: { item: QuotaWindow }) {
  const en = useTranslation().locale === 'en';
  const pace = history.get(item);
  if (!pace || pace.reset <= Date.now()) return null;
  return <span className="quota-muted block">{en ? 'In ' : '还有 '}{duration((pace.reset - Date.now()) / 60000, en)}</span>;
}

export function QuotaPace({ item }: { item: QuotaWindow }) {
  const en = useTranslation().locale === 'en';
  const pace = history.get(item);
  if (!pace || pace.reset <= Date.now()) return null;
  if (pace.checked < Date.now() - 15 * 60000) return <span className="quota-muted block">{en ? 'Refresh for an estimate' : '刷新后重新估算'}</span>;
  const estimate = !pace.remaining ? (en ? 'Depleted' : '额度已用尽')
    : !pace.perHour ? (en ? 'Sampling usage' : '消耗速度采样中')
    : (en ? 'About ' : '预计可用 ') + duration(pace.minutesLeft!, en);
  return <span className="quota-pace text-secondary" data-risk={pace.risk}
    title={en ? 'Based on measured changes in this window over the last 30 minutes.' : '依据本周期近 30 分钟内的实测额度变化估算。'}>
    {estimate}
    {pace.perHour && pace.remaining > 0 && <>
      <span>{pace.perHour.toLocaleString(undefined, { maximumFractionDigits: 2 })}{en ? ' pp/h' : ' 个百分点/小时'}</span>
      <span>{pace.risk ? (en ? 'May run out before reset' : '可能在重置前用尽') : (en ? 'On track until reset' : '预计可用至重置')}</span>
    </>}
  </span>;
}

function fresh(id?: string) {
  const pace = id && current.get(id);
  if (pace && Date.now() < Math.min(pace.reset, pace.checked + 15 * 60000)) return pace;
}

export function QuotaHint({ agentId, targets, members, warningOnly }: {
  warningOnly?: boolean;
  agentId?: string;
  targets?: RegisteredAgent[];
  members?: RegisteredAgent[];
}) {
  const en = useTranslation().locale === 'en';
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!current.size) return;
    const timer = window.setInterval(() => refresh(v => v + 1), 60000);
    return () => clearInterval(timer);
  }, []);
  const selected = targets?.find(agent => fresh(agent.id)?.risk);
  const pace = fresh(selected?.id ?? agentId);
  if (!pace || (warningOnly && !pace.risk)) return null;
  const other = selected && members?.find(agent => {
    const p = fresh(agent.id);
    return p && !p.risk && p.remaining > 0 && agentEntryAction(agent) === 'chat' && agent.status.availability === 'ready' &&
      !targets?.some(target => target.id === agent.id);
  });
  return <div className="tc-chat-column px-3 py-1 text-secondary" data-quota-hint
    style={{ color: pace.risk ? 'var(--td-warning-color-active)' : 'var(--td-text-color-secondary)' }}
    title={new Date(pace.checked).toLocaleString()}>
    {selected && selected.name + ' '}{en ? 'Quota left ' : '剩余额度 '}{Number(pace.remaining.toFixed(1))}%
    {pace.risk && (pace.remaining ? (en ? ', may run out before reset' : '，可能在重置前用尽') : (en ? ', depleted' : '，已用尽'))}
    {other && (en ? '. Consider @' : '。可考虑改为 @')}{other?.name}
  </div>;
}
