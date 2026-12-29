import { modelName } from '../../modelPresentation';
import { useEffect, useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { USAGE_WINDOWS, type UsageDashboard, type UsageDimension, type UsageRequest, type UsageScope, type UsageWindow } from '../../../shared/usage-dashboard';
import { api } from '../../api';
import { useTranslation, type Translate } from '../../i18n';
import type { RegisteredAgent } from '../../types';
import { AgentAvatar } from '../AgentAvatar';
import { EnumSelect } from '../EnumSelect';
import { UsageAnalytics } from './UsageAnalytics';

const USAGE_REFRESH_MS = 3000;

function statusText(row: UsageRequest, t: Translate) {
  if (row.status === 'replied') return t('insights.usage.replied');
  if (row.status === 'session-total') return t('insights.usage.sessionTotal');
  if (row.status === 'native-call') return t('insights.usage.nativeCall');
  if (row.status === 'aborted' || row.status === 'stopped') return t('insights.usage.stopped');
  if (row.status === 'interrupted') return t('insights.usage.interrupted');
  switch (row.failure) {
    case 'balance': return t('insights.usage.outOfBalance');
    case 'payment': return t('insights.usage.payment');
    case 'quota': return t('insights.usage.outOfQuota');
    case 'permission': return t('insights.usage.access');
    case 'authentication': return t('insights.usage.authentication');
    case 'rate-limit': return t('insights.usage.limited');
  }
  return t(row.status === 'ok' ? 'insights.usage.success' : row.status === 'running'
    ? 'insights.usage.running' : 'insights.usage.error');
}

function RequestStatus({ row, t }: { row: UsageRequest; t: Translate }) {
  const label = statusText(row, t);
  const tone = row.status === 'ok' ? 'success'
    : row.failure === 'rate-limit' ? 'warning' : row.status === 'error' ? 'danger' : 'neutral';
  return <span className="usage-state" data-tone={tone} title={label}>{label}</span>;
}

function MetricBar({ value, maximum, label, unit, samples, formatter, t }: {
  value: number | null;
  maximum: number;
  label: string;
  unit: string;
  samples: number;
  formatter: Intl.NumberFormat;
  t: Translate;
}) {
  return (
    <div className="usage-metric" title={samples ? t('insights.usage.medianSamples', { count: samples }) : undefined}>
      <div className="usage-metric-reading">
        <span className="usage-metric-label">{label}</span>
        {value === null ? <span className="quota-muted" aria-label={t('insights.usage.missing')}>—</span>
          : <span className="usage-metric-value">{formatter.format(value)} <small>{unit}</small></span>}
      </div>
      <div className="usage-track" aria-hidden="true">
        {value !== null && <span style={{ width: `${value / maximum * 100}%` }} />}
      </div>
    </div>
  );
}

export function UsagePerformancePanel({ agents }: { agents: RegisteredAgent[] }) {
  const { t, locale } = useTranslation();
  const [scope, setScope] = useState<UsageScope>('all');
  const [days, setDays] = useState<UsageWindow>(7);
  const [period, setPeriod] = useState<import('../../../shared/usage-dashboard').UsagePeriod>('auto');
  const [model, setModel] = useState('');
  const [channel, setChannel] = useState('');
  const [dimension, setDimension] = useState<UsageDimension>('model');
  const [group, setGroup] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [fullColumns, setFullColumns] = useState(false);
  const [data, setData] = useState<UsageDashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [initError, setInitError] = useState(false);
  const history = data?.localState;
  const busy = submitting || history === 'initializing' || history === 'backfilling' || history === 'syncing';
  const initialize = async () => {
    if (busy) return;
    setInitError(false);
    setSubmitting(true);
    try {
      const res = await api.post('/api/metrics/usage/initialize');
      if (!res.ok) throw new Error('Initialization unavailable');
      const result = await res.json();
      setData(current => current && { ...current, localState: result.localState });
      setRefresh(value => value + 1);
    } catch { setInitError(true); }
    finally { setSubmitting(false); }
  };
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ days: String(days), scope });
    if (period !== 'auto') query.set('period', period);
    if (model) query.set('model', model);
    if (channel) query.set('channel', channel);
    query.set('dimension', dimension);
    if (group) query.set('group', group);
    setLoading(true);
    setFailed(false);
    let inFlight = false;
    let lastSnapshot: string | undefined;
    const load = async () => {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      try {
        const response = await api.get(`/api/metrics/usage?${query}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        if (!response.ok) throw new Error('Usage request failed');
        const snapshot = await response.text();
        if (controller.signal.aborted) return;
        if (snapshot !== lastSnapshot) {
          setData(JSON.parse(snapshot) as UsageDashboard);
          lastSnapshot = snapshot;
        }
        setFailed(false);
      } catch {
        if (!controller.signal.aborted && lastSnapshot === undefined) setFailed(true);
      } finally {
        inFlight = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    const refreshVisible = () => { if (!document.hidden) void load(); };
    void load();
    const timer = window.setInterval(refreshVisible, USAGE_REFRESH_MS);
    document.addEventListener('visibilitychange', refreshVisible);
    window.addEventListener('focus', refreshVisible);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
      window.removeEventListener('focus', refreshVisible);
    };
  }, [days, model, channel, dimension, group, scope, refresh, period]);

  const agentsById = new Map(agents.map(agent => [agent.id, agent]));
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const currency = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 6 });
  const credits = new Intl.NumberFormat(locale, { maximumSignificantDigits: 4 });
  const date = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const missing = <span className="quota-muted" title={t('insights.usage.missing')} aria-label={t('insights.usage.missing')}>—</span>;
  const count = (value: number | null) => value === null ? missing : <span title={number.format(value)}>{compact.format(value)}</span>;
  const seconds = (value: number | null) => value === null ? missing : `${number.format(value / 1000)}${t('insights.usage.secondsUnit')}`;
  const routeModel = (row: { model: string | null; modelReported: boolean }) => row.model === null ? missing
    : row.modelReported ? modelName(row.model) : t('insights.usage.requested', { model: modelName(row.model) });
  const provider = (row: { provider: string | null; host: string | null; agentId: string | null }) =>
    row.provider ?? row.host ?? (row.agentId ? t('insights.usage.localRoute', { name: agentsById.get(row.agentId)?.name ?? row.agentId })
      : t('insights.usage.unknownProvider'));
  const channels = data?.channels ?? [];
  const stats = channels.reduce((total, row) => ({
    calls: total.calls + row.calls,
    limited: total.limited + row.rateLimited,
    latency: Math.max(total.latency, row.firstTextMs ?? 0),
    speed: Math.max(total.speed, row.tokensPerSecond ?? 0),
  }), { calls: 0, limited: 0, latency: 1, speed: 1 });

  return (
    <div className="usage-performance" aria-busy={loading}>
      <div className="usage-controls usage-dashboard-filters">
        {channel && <button type="button" className="usage-channel" onClick={() => setChannel('')}>{t('insights.usage.recent')}</button>}
        {group && <button type="button" className="usage-channel" onClick={() => setGroup('')}>{t('insights.usage.allGroups')}</button>}
        <EnumSelect size="compact" label={t('insights.usage.scope')} value={scope}
          options={[
            { value: 'all', label: t('insights.usage.allSources') },
            { value: 'clab', label: t('insights.usage.onlyClab') },
            { value: 'local', label: t('insights.usage.imported') },
          ]}
          onChange={value => {
            setScope(value as UsageScope);
            setModel('');
            setChannel('');
            setGroup('');
          }} />
        <EnumSelect size="compact" label={t('insights.usage.range')} value={String(days)}
          options={USAGE_WINDOWS.map(window => ({ value: String(window), label: t('insights.usage.lastDays', { days: window }) }))}
          onChange={value => {
            setDays(Number(value) as UsageWindow);
            setModel('');
            setChannel('');
            setGroup('');
          }} />
        <EnumSelect size="compact" label={locale === 'en' ? 'Group dates' : '统计周期'} value={period} onChange={setPeriod}
          options={(['auto','day','week','month'] as const).map((value,i) => ({value,
            label:(locale === 'en' ? ['Auto','Daily','Weekly','Monthly'] : ['自动分组','按日','按周','按月'])[i]}))} />
        <div className="usage-model-filter">
          <EnumSelect size="compact" label={t('insights.usage.model')} value={model}
            options={[
              { value: '', label: t('insights.usage.allModels') },
              ...(data?.models ?? []).map(value => ({ value, label: modelName(value) })),
            ]}
            onChange={value => {
              setModel(value);
              setChannel('');
              setGroup('');
            }} />
        </div>
        <button type="button" className="quota-refresh" aria-label={t('insights.usage.refresh')}
          title={t('insights.usage.refresh')} disabled={loading} onClick={() => setRefresh(value => value + 1)}>
          <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
        </button>
      </div>
      {scope !== 'clab' && history === 'ready' && <div className="usage-initialize">
        <p className="quota-muted">{t('insights.usage.extraHint')}</p>
        <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void initialize()}>
          {t('insights.usage.syncUsage')}
        </button>
      </div>}
      {scope !== 'clab' && history && history !== 'ready' && (
        <div className="usage-initialize">
          <p role="status" className="quota-muted">
            {busy ? t(history === 'backfilling' ? 'insights.usage.backfilling' : 'insights.usage.initializing')
              : initError || history === 'failed' ? t('insights.usage.initFailed')
              : history === 'partial' ? t('insights.usage.partial')
              : history === 'empty' ? t('insights.usage.noHistory')
              : <>
                  {t('insights.usage.initHint')}
                  <span className="mt-1 block">{t('insights.usage.extraHint')}</span>
                </>}
          </p>
          {!busy && <button type="button" className="tc-btn-secondary" onClick={() => void initialize()}>
            {t(history === 'available' && !initError ? 'insights.usage.initialize' : 'insights.usage.tryAgain')}
          </button>}
        </div>
      )}
      {data?.analysis && data.total > 0 && !failed && !loading && <p data-usage-coverage className="quota-muted usage-history-hint">
        {t('insights.usage.coverage', { count: number.format(data.total), tokens: number.format(data.analysis.summary.metrics.tokens.samples),
          cost: number.format(data.analysis.summary.metrics.cost.samples) })}
      </p>}
      {data && data.imported > 0 && !failed && !loading &&
        <p className="quota-muted usage-history-hint">{t('insights.usage.includesHistory', { count: number.format(data.imported) })}</p>}
      {data?.analysis && data.total > 0 && !failed && (
        <UsageAnalytics data={data.analysis} dimension={dimension} selectedGroup={group}
          onDimension={next => { setDimension(next); setGroup(''); }}
          onGroup={id => setGroup(current => current === id ? '' : id)}
          agentName={id => agentsById.get(id)?.name ?? id} />
      )}
      <section id="usage-request-list" aria-labelledby="usage-requests">
        <div className="usage-heading usage-performance-header">
          <div className="usage-list-heading">
            <h2 id="usage-requests">{t('insights.usage.requests')}</h2>
            {data && !loading && !failed && <span className="quota-muted">{t('insights.usage.shown', { shown: data.requests.length, total: data.total })}</span>}
          </div>
          {Boolean(data?.requests.length) && <button type="button" className="usage-column-toggle" aria-pressed={fullColumns}
            onClick={() => setFullColumns(value => !value)}>{t('insights.usage.fullColumns')}</button>}
        </div>
        {failed || loading || !data?.requests.length ? (
          <p className="quota-message" role="status">{t(failed ? 'insights.usage.failed' : loading ? 'insights.usage.loading' : 'insights.usage.noRecords')}</p>
        ) : (
          <div className="usage-table-wrap" role="region" aria-labelledby="usage-requests" tabIndex={0} data-full-columns={fullColumns || undefined}>
            <table className="usage-table">
              <colgroup>
                <col className="usage-time-col" /><col className="usage-agent-col" /><col className="usage-model-col usage-optional" />
                <col className="usage-session-col usage-optional" /><col className="usage-model-col" />
                <col span={3} className="usage-count-col" /><col className="usage-cache-col" /><col className="usage-cost-col" />
                <col span={2} className="usage-delay-col" /><col className="usage-speed-col" /><col className="usage-status-col" />
              </colgroup>
              <thead><tr>
                <th scope="col">{t('insights.usage.time')}</th><th scope="col">{t('insights.usage.agent')}</th>
                <th scope="col" className="usage-optional">{t('insights.usage.requestedModel')}</th>
                <th scope="col" className="usage-optional">{t('insights.usage.session')}</th>
                <th scope="col">{t('insights.usage.model')}</th>
                <th scope="col" className="usage-number">{t('insights.usage.inputTokens')}</th>
                <th scope="col" className="usage-number">{t('insights.usage.outputTokens')}</th>
                <th scope="col" className="usage-number">{t('insights.usage.totalTokens')}</th>
                <th scope="col" className="usage-number">{t('insights.usage.cacheHit')}</th>
                <th scope="col" className="usage-number">{t('insights.usage.cost')}</th>
                <th scope="col" className="usage-number">{t('insights.usage.firstText')}</th>
                <th scope="col" className="usage-number">{t('insights.usage.duration')}</th>
                <th scope="col" className="usage-number">{t('insights.usage.speed')}</th>
                <th scope="col">{t('insights.usage.status')}</th>
              </tr></thead>
              <tbody>{data.requests.map(row => {
                const agent = agentsById.get(row.agentId);
                const name = agent?.name ?? row.agentId;
                return <tr key={row.id}>
                  <td className="usage-time"><time dateTime={new Date(row.started).toISOString()} title={new Date(row.started).toLocaleString(locale)}>
                    {date.format(row.started)}
                  </time></td>
                  <td>
                    <span className="usage-agent" title={provider(row)}>
                      <AgentAvatar id={row.agentId} name={name} icon={agent?.icon} src={agent?.logoUrl} tileSize={16} showTooltip={false} />
                      <span>{name}</span><small>{row.status === 'replied' ? t('insights.usage.imported') : row.provider ?? row.host ?? t('insights.usage.nativeRoute')}</small>
                    </span>
                  </td>
                  <td className="usage-secondary usage-optional" title={row.requestedModel ?? undefined}>{row.requestedModel ? modelName(row.requestedModel) : missing}</td>
                  <td className="usage-secondary usage-optional">{row.sessionKind === null ? missing
                    : t(row.sessionKind === 'group' ? 'insights.usage.groupSession' : 'insights.usage.directSession')}</td>
                  <td title={row.model === null ? undefined : row.modelReported ? row.model : t('insights.usage.requested', { model: row.model })}>
                    {row.model ?? missing}
                  </td>
                  <td className="usage-number">{count(row.inputTokens)}</td>
                  <td className="usage-number">{count(row.generatedTokens)}</td>
                  <td className="usage-number usage-secondary">{row.tokensOmitted
                    ? <span className="quota-muted" title={t('chat.turnUsage.tokenOmitted')}>—</span> : count(row.tokens)}</td>
                  <td className="usage-number">{row.cacheHitRate === null ? missing : percent.format(row.cacheHitRate)}</td>
                  <td className="usage-number usage-cost">
                    {row.costUsd !== null && <div>{currency.format(row.costUsd)}</div>}
                    {row.estimatedCostUsd != null && <div className="usage-credit">
                      {t('insights.usage.estimate', { value: currency.format(row.estimatedCostUsd) })}</div>}
                    {row.workbuddyCredits != null && <div className="usage-credit">
                      {t('chat.turnUsage.qoderCredits', { count: credits.format(row.workbuddyCredits) })}</div>}
                    {row.qoderCredits !== null &&
                      <div className="usage-credit">{t('chat.turnUsage.qoderCredits', { count: credits.format(row.qoderCredits) })}</div>}
                    {row.qoderSessionCredits !== null && row.qoderCredits === null &&
                      <div className="usage-credit" title={t('chat.turnUsage.qoderSessionCredits', { count: credits.format(row.qoderSessionCredits) })}>
                        {t('chat.turnUsage.qoderSessionCredits', { count: credits.format(row.qoderSessionCredits) })}
                      </div>}
                    {row.costUsd === null && row.estimatedCostUsd == null && row.workbuddyCredits == null && row.qoderCredits === null && row.qoderSessionCredits === null && missing}
                  </td>
                  <td className="usage-number">{seconds(row.firstTextMs)}</td>
                  <td className="usage-number" data-latency={row.status === 'ok' && row.durationMs !== null
                    ? row.durationMs >= 45_000 ? 'slow' : row.durationMs >= 20_000 ? 'elevated' : undefined : undefined}>
                    {seconds(row.durationMs)}
                    {row.durationKind && <div className="usage-credit usage-secondary">
                      {t(row.durationKind === 'api' ? 'insights.usage.apiTime' : 'insights.usage.elapsed')}</div>}
                  </td>
                  <td className="usage-number">{row.tokensPerSecond === null ? missing : `${number.format(row.tokensPerSecond)}${t('insights.usage.speedUnit')}`}</td>
                  <td><RequestStatus row={row} t={t} /></td>
                </tr>;
              })}</tbody>
            </table>
          </div>
        )}
      </section>
      {data && !failed && channels.length > 0 && (
        <details className="usage-channel-details">
          <summary className="usage-channel-summary"><ChevronRight size={16} aria-hidden="true" />
            <span>{t('insights.usage.channels')}</span>
          </summary>
          <div className="usage-comparison">
            <dl className="usage-overview">
              <div><dt>{t('insights.usage.totalCalls')}</dt><dd>{number.format(stats.calls)}</dd></div>
              <div><dt>{t('insights.usage.channelCount')}</dt><dd>{number.format(channels.length)}</dd></div>
              <div><dt>{t('insights.usage.rateLimitCount')}</dt><dd data-warning={stats.limited > 0 || undefined}>{number.format(stats.limited)}</dd></div>
            </dl>
            <div className="usage-channel-header usage-channel-grid" aria-hidden="true">
              <span>{t('insights.usage.provider')} / {t('insights.usage.model')}</span>
              <span>{t('insights.usage.firstText')} <small>{t('insights.usage.latencyDirection')}</small></span>
              <span>{t('insights.usage.speed')} <small>{t('insights.usage.speedDirection')}</small></span>
              <span>{t('insights.usage.calls')} / {t('insights.usage.limited')}</span>
            </div>
            <ul className="usage-channels">
              {channels.map(row => (
                <li key={row.id} className="usage-channel-grid" data-selected={row.id === channel || undefined}>
                  <button className="usage-provider" type="button" aria-pressed={row.id === channel} aria-controls="usage-request-list"
                    title={row.host ?? undefined} onClick={() => { setGroup(''); setChannel(row.id === channel ? '' : row.id); }}>
                    <span>
                      <strong>{provider(row)}</strong>
                      <small className="flex flex-wrap items-baseline gap-x-2">
                        <span>{routeModel(row)}</span>
                      </small>
                    </span>
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                  <MetricBar value={row.firstTextMs} maximum={stats.latency} label={t('insights.usage.firstText')} unit="ms"
                    samples={row.firstTextSamples} formatter={number} t={t} />
                  <MetricBar value={row.tokensPerSecond} maximum={stats.speed} label={t('insights.usage.speed')} unit="TPS"
                    samples={row.speedSamples} formatter={number} t={t} />
                  <p className="usage-route-count" aria-label={`${t('insights.usage.calls')} ${row.calls}, ${t('insights.usage.limited')} ${row.rateLimited}`}>
                    {number.format(row.calls)} <span>/</span> <span data-warning={row.rateLimited > 0 || undefined}>{number.format(row.rateLimited)}</span>
                    <small className="usage-route-label" aria-hidden="true">{t('insights.usage.calls')} / {t('insights.usage.limited')}</small>
                  </p>
                </li>
              ))}
            </ul>
          </div>
        </details>
      )}
      <p className="quota-muted usage-source">{t('insights.usage.localRecords')}</p>
    </div>
  );
}
