import { PageInner } from '../PageShell';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowUpRight, ChevronRight, RefreshCw, Search } from 'lucide-react';
import type { AgentQuotaGroup, QuotaUnavailable, QuotaWindow } from '../../../shared/agent-quota';
import { QUOTA_AGENT_IDS } from '../../../shared/agent-quota';
import { api } from '../../api';
import { readSseStream } from '../../lib/sse-parse';
import { agentEntryAction, type RegisteredAgent } from '../../types';
import { useTranslation } from '../../i18n';
import { AgentAvatar } from '../AgentAvatar';
import { UsagePerformancePanel } from './UsagePerformancePanel';
import './quota.css';
import { QuotaPace, UntilReset, recordQuota } from '../QuotaPace';
import { subscribeCredentialChanges } from '../../lib/credentialEvents';

const unavailableText: Record<QuotaUnavailable, string> = {
  'needs-login': '需要登录',
  'api-key': 'API 密钥无订阅额度',
  'missing-cli': '未找到运行组件',
  'no-data': '上游未提供额度',
  'no-plan': '当前连接无可用套餐',
  'needs-workspace-trust': 'CLI 等待工作区信任确认',
  'outdated-cli': '当前版本暂不支持',
  'credential-locked': '凭据由应用保护',
  'external-provider': '额度由服务商管理',
  'access-denied': '额度接口未授权',
  'read-failed': '额度读取失败',
};

const supportedAgents = new Set<string>(QUOTA_AGENT_IDS);
const quotaTabs = [
  { id: 'performance', label: 'insights.usage.performance' },
  { id: 'agent', label: 'insights.usage.subscription' },
  { id: 'api', label: 'insights.usage.balance' },
] as const;
type QuotaTab = (typeof quotaTabs)[number]['id'];

const resetFormat = new Intl.DateTimeFormat(undefined, {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const percentFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const creditFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

function balanceText({ amount, currency }: { amount: number; currency: string }): string {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
}

interface WorkBuddyWebsiteBridge {
  readWorkBuddyWebQuota?(): Promise<AgentQuotaGroup | null>;
  openWorkBuddyWebsite?(): Promise<AgentQuotaGroup | null>;
}

function windowLabel(minutes: number | null): string {
  if (!minutes) return '周期未提供';
  if (minutes % 1440 === 0) return minutes / 1440 + ' 天';
  if (minutes % 60 === 0) return minutes / 60 + ' 小时';
  return minutes + ' 分钟';
}

function Remaining({ window }: { window: QuotaWindow }) {
  const value = window.remainingPercent;
  const severity = value === 0 ? 'exhausted' : value <= 20 ? 'low' : 'normal';
  return (
    <span className="quota-remaining" data-severity={severity}>
      <span className="quota-meter" aria-hidden="true">
        <span style={{ width: value + '%' }} />
      </span>
      <span className="quota-percent">{value > 0 && value < 0.1 ? '<0.1' : percentFormat.format(value)}%</span>
      <span className="quota-muted" title={window.label ? windowLabel(window.durationMinutes) : undefined}>
        {window.label ?? windowLabel(window.durationMinutes)}
      </span>
    </span>
  );
}

function ResetTime({ window }: { window: QuotaWindow }) {
  return window.resetsAt
    ? <time dateTime={window.resetsAt} data-expiry={window.boundary === 'expires' || undefined}
        title={new Date(window.resetsAt).toLocaleString()}>
        {window.boundary === 'expires' && '到期 '}{resetFormat.format(new Date(window.resetsAt))}
      </time>
    : <span className="quota-muted">未提供</span>;
}

interface Row {
  id: string;
  members: RegisteredAgent[];
  group?: AgentQuotaGroup;
}

function isConnected(row: Row): boolean {
  return row.group?.reading.state === 'available' || row.members.some(agent => agentEntryAction(agent) === 'chat');
}

function primaryWindow(group?: AgentQuotaGroup): QuotaWindow | undefined {
  if (group?.reading.state !== 'available') return;
  return group.reading.pools.flatMap(pool => pool.windows).filter(w=>!w.resetsAt || Date.parse(w.resetsAt)>Date.now())
    .sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
}

function QuotaRow({ row, tab, loading, failed, actions }: {
  row: Row;
  tab: QuotaTab;
  loading: boolean;
  failed: boolean;
  actions?: React.ReactNode;
}) {
  const { group, members } = row;
  const reading = group?.reading;
  const available = reading?.state === 'available';
  const modelApi = tab === 'api';
  const mainWindow = primaryWindow(group);
  const mainPool = mainWindow && available && reading.pools.length > 1
    ? reading.pools.find(pool=>pool.windows.includes(mainWindow)) : undefined;
  const first = members[0] ?? { id: group?.id ?? '', name: group?.accountLabel ?? '', icon:undefined,
    logoUrl:undefined, vendor:group?.source, sdkProvider:undefined };
  const supported = first.sdkProvider === 'codex' || supportedAgents.has(first.id);
  const credits = available && reading.pools.length === 1 ? reading.pools[0].credits : null;
  const balances = available ? reading.pools.flatMap(pool => pool.balance ? [balanceText(pool.balance)] : []) : [];
  let label = modelApi ? '暂不支持查询余额' : '额度暂未接入';
  if (reading?.state === 'available') label = modelApi ? '余额未提供' : '周期额度未提供';
  else if (reading) label = modelApi && reading.state === 'no-data' ? '上游未提供余额' : unavailableText[reading.state];
  else if (!modelApi && supported) label = loading ? '正在读取…' : failed ? '额度读取失败' : '暂无额度';
  const canExpand = Boolean(group || actions) || members.length > 1;
  const fields = (
    <>
      <span className="quota-agent">
        <AgentAvatar id={first.id} name={first.name} icon={first.icon} src={first.logoUrl} tileSize={26} />
        <span className="quota-agent-text">
          <span className="quota-agent-name">{group?.providerId || members.length > 1 ? group?.accountLabel : first.name}</span>
          <span className="quota-muted">
            {members.length > 1 ? members.length + ' 个 Agent 共用额度' : (group?.providerId ? group.source : group?.accountLabel ?? first.vendor)}
          </span>
        </span>
      </span>
      <span className="quota-value">
        {mainPool && <span className="quota-muted">{mainPool.name ?? mainPool.id}（余量最低）</span>}
        {mainWindow ? <Remaining window={mainWindow} /> : balances.length ? <span>{balances.join('，')}</span>
          : credits !== null ? <span>{creditFormat.format(Number(credits))} 积分</span>
            : <span className="quota-muted">{label}</span>}
        {mainWindow && <QuotaPace item={mainWindow} />}
      </span>
      {!modelApi && (
        <span className="quota-reset">
          {mainWindow ? <><ResetTime window={mainWindow} /><UntilReset item={mainWindow} /></> : <span className="quota-muted">—</span>}
        </span>
      )}
      {canExpand && <ChevronRight size={15} className="quota-chevron" aria-hidden="true" />}
    </>
  );
  if (!canExpand) return <div className="quota-row">{fields}</div>;
  return (
    <details className="quota-details">
      <summary className="quota-row">{fields}</summary>
      <div className="quota-detail-body">
        {members.length > 1 && <div className="quota-members">{members.map(agent => agent.name).join('、')}</div>}
        {reading && reading.state !== 'available' && reading.detail && <div>{reading.detail}</div>}
        {available && reading.pools.map(pool => (
          <div className="quota-pool" key={pool.id}>
            {reading.pools.length > 1 && <div className="quota-pool-name">{pool.name ?? (pool.id === 'codex' ? 'Codex' : pool.id)}</div>}
            {pool.windows.map((window, index) => (
              <div className="quota-window" key={window.id ?? index}>
                <Remaining window={window} />
                {window.remainingCount != null && <span className="quota-muted">剩余 {window.remainingCount}{window.limitCount != null && ' / '+window.limitCount}</span>}
                <span className="quota-muted">{window.boundary !== 'expires' && '重置 '}<ResetTime window={window} /></span>
                <QuotaPace item={window} />
              </div>
            ))}
            {pool.credits !== null && (
              <div className="quota-muted">积分余额 {Number(pool.credits).toLocaleString(undefined, { maximumFractionDigits: 2 })}</div>
            )}
            {pool.balance && <div className="quota-muted">API 余额 {balanceText(pool.balance)}</div>}
          </div>
        ))}
        {group && <div className="quota-muted">来源 {group.source ?? group.accountLabel}，查询于 {timeFormat.format(new Date(group.checkedAt))}</div>}
        {actions}
      </div>
    </details>
  );
}

export function QuotaPanel({ agents }: { agents: RegisteredAgent[] }) {
  const { t } = useTranslation();
  const tabId = useId();
  const [params, setParams] = useSearchParams();
  const tab: QuotaTab = quotaTabs.find(item => item.id === params.get('quota'))?.id ?? 'performance';
  const setTab = (next: QuotaTab) => {
    if (next === tab) return;
    const search = new URLSearchParams(params);
    search.delete('view');
    if (next !== 'performance') search.set('quota', next);
    else search.delete('quota');
    setParams(search);
  };
  return (
    <PageInner as="section" className="quota-panel" aria-label={t('insights.usage.title')}>
      <div className="quota-tabs" role="tablist" aria-label={t('insights.usage.title')} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const here = quotaTabs.findIndex(item => item.id === tab);
        const last = quotaTabs.length - 1;
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? last
          : (here + (event.key === 'ArrowRight' ? 1 : last)) % quotaTabs.length;
        const next = quotaTabs[index].id;
        setTab(next);
        event.currentTarget.querySelector<HTMLButtonElement>(`[data-quota-tab="${next}"]`)?.focus();
      }}>
        {quotaTabs.map(item => (
          <button key={item.id} type="button" role="tab" id={`${tabId}-${item.id}`}
            aria-selected={tab === item.id} aria-controls={`${tabId}-panel`} tabIndex={tab === item.id ? 0 : -1}
            data-quota-tab={item.id} onClick={() => setTab(item.id)}>
            {t(item.label)}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${tab}`} data-quota-kind={tab}>
        {tab === 'performance' ? <UsagePerformancePanel agents={agents} /> : <Balances agents={agents} tab={tab} />}
      </div>
    </PageInner>
  );
}

function Balances({ agents, tab }: { agents: RegisteredAgent[]; tab: Exclude<QuotaTab, 'performance'> }) {
  const website = (window as Window & { clab?: WorkBuddyWebsiteBridge }).clab;
  const [queries, setQueries] = useState({ agent: '', api: '' });
  const [groups, setGroups] = useState<AgentQuotaGroup[]>([]);
  const [websiteQuota, setWebsiteQuota] = useState<AgentQuotaGroup | null | undefined>(undefined);
  const [websiteChecking, setWebsiteChecking] = useState(false);
  const [websiteOpening, setWebsiteOpening] = useState(false);
  const [websiteError, setWebsiteError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const websiteRead = useRef<Promise<AgentQuotaGroup | null> | null>(null);
  const refreshWebsite = useCallback(async () => {
    if (!website?.readWorkBuddyWebQuota || websiteRead.current) return;
    setWebsiteChecking(true);
    setWebsiteError(false);
    const request = website.readWorkBuddyWebQuota();
    websiteRead.current = request;
    try {
      const result = await request;
      if (websiteRead.current === request) {
        if (result) recordQuota(result);
        setWebsiteQuota(result);
      }
    } catch {
      if (websiteRead.current === request) setWebsiteError(true);
    } finally {
      if (websiteRead.current === request) {
        websiteRead.current = null;
        setWebsiteChecking(false);
      }
    }
  }, [website]);

  const openWebsite = async () => {
    setWebsiteOpening(true);
    setWebsiteError(false);
    try {
      const result = await website?.openWorkBuddyWebsite?.();
      if (result) {
        websiteRead.current = null;
        setWebsiteChecking(false);
        recordQuota(result);
        setWebsiteQuota(result);
      }
    } catch {
      setWebsiteError(true);
    } finally {
      setWebsiteOpening(false);
    }
  };

  const refresh = useCallback(async (force = false) => {
    void refreshWebsite();
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    try {
      const response = await api.get('/api/metrics/quotas?stream=1' + (force ? '&refresh=1' : ''), {
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Quota request failed');
      const received = new Map<string, AgentQuotaGroup>();
      let complete = false;
      if (response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
        await readSseStream(response, (event: { group?: AgentQuotaGroup; done?: boolean }) => {
          if (controller.signal.aborted) return;
          complete ||= event.done === true;
          const { group } = event;
          if (!group) return;
          recordQuota(group);
          received.set(group.id, group);
          setGroups(current => [...current.filter(item => item.id !== group.id), group]);
        });
      } else {
        // Older backend processes return a single JSON response.
        const data: { groups: AgentQuotaGroup[] } = await response.json();
        if (controller.signal.aborted) return;
        for (const group of data.groups) { recordQuota(group); received.set(group.id, group); }
        complete = true;
      }
      if (controller.signal.aborted) return;
      if (!complete) throw new Error('Incomplete quota response');
      setGroups([...received.values()]);
      setFailed(false);
    } catch {
      if (controller.signal.aborted) return;
      setFailed(true);
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  }, [refreshWebsite]);

  useEffect(() => {
    void refresh();
    const unsubscribe = subscribeCredentialChanges(() => {
      pending.current?.abort();
      pending.current = null;
      setGroups([]);
      void refresh(true);
    });
    const update = () => { if (document.visibilityState === 'visible') void refresh(); };
    const timer = window.setInterval(update, 60_000);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
      pending.current?.abort();
      pending.current = null;
      websiteRead.current = null;
    };
  }, [refresh]);

  const displayedGroups = websiteQuota
    ? [...groups.filter(group => !group.agentIds.includes('workbuddy')), websiteQuota]
    : groups;
  const modelApi = tab === 'api';
  const members = agents.filter(agent => (agent.kind === 'http') === modelApi);
  const grouped = new Set(displayedGroups.flatMap(group => group.agentIds));
  const rows: Row[] = [
    ...displayedGroups.filter(group=>group.kind === 'api' ? modelApi || group.agentIds.some(id=>members.some(a=>a.id===id))
      : !modelApi || group.agentIds.some(id=>members.some(a=>a.id===id))).map(group => ({
      id: group.agentIds.includes('workbuddy') ? 'workbuddy' : group.id, group,
      members: (modelApi ? agents : members).filter(agent => group.agentIds.includes(agent.id)) })),
    ...members.filter(agent => !grouped.has(agent.id)).map(agent => ({ id: agent.id, members: [agent] })),
  ].filter((row: Row) => row.members.length > 0 || !!(modelApi && row.group?.providerId));
  const query = queries[tab];
  const filter = query.trim().toLocaleLowerCase();
  const visible = rows.filter(row => [
    row.group?.accountLabel,
    ...row.members.flatMap(agent => [agent.name, agent.vendor, agent.familyName, agent.id]),
  ].some(text => text?.toLocaleLowerCase().includes(filter)));
  visible.sort((a, b) => {
    const remaining = (row: Row) => (modelApi ? undefined : primaryWindow(row.group)?.remainingPercent)
      ?? (row.group?.reading.state === 'available' ? 101 : row.group ? 102 : 103);
    return remaining(a) - remaining(b) || (a.members[0]?.name ?? a.group?.accountLabel ?? '').localeCompare(b.members[0]?.name ?? b.group?.accountLabel ?? '');
  });
  const connected = visible.filter(isConnected);
  const more = visible.filter(row => !isConnected(row));
  const connectedCount = connected.length;
  const canRefresh = !modelApi || rows.some(row => row.group);
  const searchLabel = modelApi ? '搜索模型服务或账号' : '搜索 Agent 或账号';
  const websiteConnected = websiteQuota?.reading.state === 'available';
  const websiteActions = website?.openWorkBuddyWebsite && (
    <div className="quota-website-actions">
      <button type="button" disabled={websiteOpening} onClick={() => void openWebsite()}>
        <ArrowUpRight size={14} aria-hidden="true" />
        {websiteOpening ? '等待官网登录…' : websiteConnected ? '查看官网余额' : '登录 WorkBuddy 官网'}
      </button>
      {websiteConnected && (
        <button type="button" disabled={websiteChecking} onClick={() => void refreshWebsite()}>
          <RefreshCw size={14} className={websiteChecking ? 'animate-spin' : undefined} aria-hidden="true" />
          刷新积分余额
        </button>
      )}
      {websiteError && <span className="quota-muted" role="status">WorkBuddy 官网连接失败，请重试。</span>}
    </div>
  );
  const renderRows = (items: Row[]) => (
    <ul className="quota-list">
      {items.map(row => <li key={row.id}><QuotaRow row={row} tab={tab} loading={loading} failed={failed}
        actions={row.id === 'workbuddy' ? websiteActions : undefined} /></li>)}
    </ul>
  );

  return (
    <>
        <div className="quota-toolbar">
          <label className="quota-search">
            <Search size={16} aria-hidden="true" />
            <input type="search" aria-label={searchLabel} placeholder={searchLabel} value={query}
              onChange={event => setQueries({ ...queries, [tab]: event.target.value })} />
          </label>
          <span className="quota-muted" aria-live="polite">{connectedCount} 个已连接</span>
          {canRefresh && (
            <button type="button" className="quota-refresh" title={modelApi ? '刷新余额' : '刷新额度'}
              aria-label={modelApi ? '刷新余额' : '刷新额度'} disabled={loading} onClick={() => void refresh(true)}>
              <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
            </button>
          )}
        </div>
        {failed && canRefresh && <div className="quota-message" role="status">暂时无法更新额度，将自动重试。</div>}
        {visible.length ? (
          <>
            {connected.length > 0 ? (
              <div className="quota-ledger">
                <div className="quota-column-labels" aria-hidden="true">
                  <span>{modelApi ? '模型服务 / 账号' : 'Agent / 账号'}</span>
                  <span>{modelApi ? '账户余额' : '剩余额度'}</span>
                  {!modelApi && <span>重置时间</span>}
                </div>
                {renderRows(connected)}
              </div>
            ) : !filter && <div className="quota-message">{modelApi ? '暂无已连接的模型服务' : '暂无在线 Agent'}</div>}
            {more.length > 0 && (
              <details className="quota-more" key={tab + (filter ? '-search' : '')} open={Boolean(filter) || undefined}>
                <summary>
                  <ChevronRight size={15} aria-hidden="true" />
                  更多 <span className="quota-muted">{more.length} 项</span>
                </summary>
                {renderRows(more)}
              </details>
            )}
          </>
        ) : (
          <div className="quota-message">
            {filter ? modelApi ? '未找到匹配的模型服务' : '未找到匹配的 Agent'
              : modelApi ? '暂无模型 API' : loading ? '正在读取额度…' : '暂无 Agent'}
          </div>
        )}
    </>
  );
}
