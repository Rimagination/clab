import { modelName } from '../../modelPresentation';
import { useEffect, useRef, useState } from 'react';
import { BarChart3, ChartNoAxesCombined } from 'lucide-react';
import { isUsageAverage, USAGE_DIMENSIONS, USAGE_METRICS, type UsageAnalysis,
  type UsageBreakdown, type UsageDimension, type UsageMeasure, type UsageMetric } from '../../../shared/usage-dashboard';
import { useTranslation, type MessageKey } from '../../i18n';

const METRIC_LABELS: Record<UsageMetric, MessageKey> = {
  tokens: 'insights.usage.tokens', cost: 'insights.usage.cost', requests: 'insights.usage.totalCalls',
  speed: 'insights.usage.speed', firstText: 'insights.usage.firstText', traffic: 'insights.usage.traffic',
};
const DIMENSION_LABELS: Record<UsageDimension, MessageKey> = {
  model: 'insights.usage.model', modelProvider: 'insights.usage.modelProvider',
  provider: 'insights.usage.provider', agent: 'insights.usage.agent',
};
const LEADING_GROUPS = 5;
type PlotKind = 'bar' | 'line';
type Series = { id: string; name: string; color: string; values: (number | null)[] };

function groupColor(index: number) {
  return '--tc-chart-' + (Math.min(index, LEADING_GROUPS) + 1);
}

function selectionSeries(groups: UsageBreakdown[], metric: UsageMetric, nameOf: (group: UsageBreakdown) => string,
  other: string, bucketCount: number): Series[] {
  const withValue = groups.filter(group => group.summary.metrics[metric].value !== null);
  const shown = withValue.length <= LEADING_GROUPS + 1 ? withValue : withValue.slice(0, LEADING_GROUPS);
  const series = shown.map(group => ({
    id: group.id, name: nameOf(group), color: groupColor(groups.indexOf(group)),
    values: group.buckets.map(bucket => bucket?.[metric].value ?? null),
  }));
  if (shown.length < withValue.length) {
    const remaining = withValue.slice(shown.length);
    series.push({ id: 'other', name: other, color: groupColor(LEADING_GROUPS),
      values: Array.from({ length: bucketCount }, (_, index) => {
        let weight = 0;
        let sum = 0;
        for (const group of remaining) {
          const item = group.buckets[index]?.[metric];
          if (!item || item.value === null) continue;
          const multiplier = isUsageAverage(metric) ? item.samples : 1;
          sum += item.value * multiplier;
          weight += multiplier;
        }
        return weight ? isUsageAverage(metric) ? sum / weight : sum : null;
      }),
    });
  }
  return series;
}

function chartCeiling(value: number, whole: boolean) {
  if (!value) return whole ? 4 : 1;
  if (whole && value <= 4) return 4;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  return ([1, 2, 4, 8, 10].find(step => step * magnitude >= value) ?? 10) * magnitude;
}

function UsagePlot({ starts, stepMs, series, kind, metric, format }: {
  starts: number[]; stepMs: number; series: Series[]; kind: PlotKind; metric: UsageMetric;
  format: (metric: UsageMetric, value: number, axis?: boolean) => string;
}) {
  const { t, locale } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const [cursor, setCursor] = useState(0);
  const stacked = kind === 'bar' && !isUsageAverage(metric);
  const peak = Math.max(0, ...starts.map((_, index) => {
    const values = series.map(item => item.values[index] ?? 0);
    return stacked ? values.reduce((sum, value) => sum + value, 0) : Math.max(0, ...values);
  }));
  const max = chartCeiling(peak, metric === 'requests' || metric === 'tokens');
  const ticks = [0, .25, .5, .75, 1];
  const dates = new Intl.DateTimeFormat(locale, stepMs < 86_400_000
    ? { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { month: 'numeric', day: 'numeric' });
  const timeOnly = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const labels = starts.filter((_, index) => index % Math.ceil((starts.length - 1) / 6) === 0 || index === starts.length - 1);
  const index = active !== null && active < starts.length ? active : null;
  const readings = (at: number) => series.flatMap(item => {
    const value = item.values[at];
    return value == null ? [] : [{ ...item, value }];
  });
  const tooltip = index === null ? [] : readings(index);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    function draw(width: number, height: number) {
      if (!canvas || !ctx || !width || !height) return;
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      // Canvas cannot resolve CSS variables in fillStyle or repaint on theme changes.
      const style = getComputedStyle(canvas);
      const colors = series.map(item => style.getPropertyValue(item.color).trim());
      const band = width / starts.length;
      const top = 5;
      const scale = (height - top) / max;
      if (kind === 'bar') {
        const blockWidth = Math.min(36, band * .68);
        const widthPerGroup = stacked ? blockWidth : blockWidth / Math.max(series.length, 1);
        for (let step = 0; step < starts.length; step++) {
          let base = height;
          for (const [groupIndex, item] of series.entries()) {
            const value = item.values[step];
            if (value == null || value <= 0) continue;
            const x = (step + .5) * band - blockWidth / 2 + (stacked ? 0 : widthPerGroup * groupIndex);
            const bar = value * scale;
            ctx.fillStyle = colors[groupIndex];
            ctx.fillRect(x, (stacked ? base : height) - bar, widthPerGroup, bar);
            if (stacked) base -= bar;
          }
        }
        return;
      }
      for (const [groupIndex, item] of series.entries()) {
        let continues = false;
        ctx.strokeStyle = ctx.fillStyle = colors[groupIndex];
        ctx.lineWidth = 2;
        ctx.beginPath();
        item.values.forEach((value, step) => {
          if (value === null) { continues = false; return; }
          const x = (step + .5) * band;
          const y = height - value * scale;
          if (continues) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
          continues = true;
        });
        ctx.stroke();
        item.values.forEach((value, step) => {
          if (value === null) return;
          ctx.beginPath();
          ctx.arc((step + .5) * band, Math.min(height - 2, height - value * scale), 2.3, 0, 2 * Math.PI);
          ctx.fill();
        });
      }
    }
    const observer = new ResizeObserver(([entry]) => draw(entry.contentRect.width, entry.contentRect.height));
    observer.observe(canvas);
    const theme = new MutationObserver(() => draw(canvas.clientWidth, canvas.clientHeight));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-accent-preset', 'theme-mode'] });
    return () => { observer.disconnect(); theme.disconnect(); };
  }, [starts, series, max, kind, stacked]);

  return <div className="usage-chart" data-usage-plot={kind}>
    <div className="usage-plot">
      {ticks.map(tick => <div key={tick} className="usage-grid-line" style={{ bottom: `calc(${tick * 100}% - ${tick * 5}px)` }}
        aria-hidden="true"><span>{format(metric, tick * max, true)}</span></div>)}
      <canvas ref={canvasRef} aria-hidden="true" />
      <div className="usage-chart-buckets" role="group" aria-label={t('insights.usage.chartValues')}
        onPointerLeave={() => setActive(null)}>
        {starts.map((at, bucket) => <button type="button" key={at} tabIndex={bucket === Math.min(cursor, starts.length - 1) ? 0 : -1}
          data-active={bucket === index || undefined} onPointerEnter={() => setActive(bucket)}
          onFocus={() => { setCursor(bucket); setActive(bucket); }} onBlur={() => setActive(null)}
          onClick={() => setActive(bucket)}
          onKeyDown={event => {
            if (event.key === 'Escape') { setActive(null); return; }
            const shift = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
            if (!shift) return;
            event.preventDefault();
            const next = event.currentTarget.parentElement?.children[bucket + shift] as HTMLElement | undefined;
            next?.focus();
          }}
          aria-label={[dates.format(at), ...readings(bucket).map(item => `${item.name} ${format(metric, item.value)}`)].join(', ')} />)}
      </div>
      {index !== null && <div className="usage-chart-tooltip" style={{ left: `${(index + .5) / starts.length * 100}%` }}
        data-half={index >= starts.length / 2 ? 'end' : 'start'} aria-hidden="true">
        <strong>{dates.format(starts[index])}</strong>
        {tooltip.length ? tooltip.map(item => <div key={item.id}><i style={{ background: 'var(' + item.color + ')' }}/><span>{item.name}</span>
          <b>{format(metric, item.value)}</b></div>) : <span>{t('insights.usage.missing')}</span>}
      </div>}
    </div>
    <div className="usage-x-axis" aria-hidden="true">
      {labels.map(at => <span key={at}>{stepMs === 3_600_000 ? timeOnly.format(at) : dates.format(at)}</span>)}
    </div>
  </div>;
}

export function UsageAnalytics({ data, dimension, selectedGroup, onDimension, onGroup, agentName }: {
  data: UsageAnalysis;
  dimension: UsageDimension;
  selectedGroup: string;
  onDimension: (dimension: UsageDimension) => void;
  onGroup: (id: string) => void;
  agentName: (id: string) => string;
}) {
  const { t, locale } = useTranslation();
  const [metric, setMetric] = useState<UsageMetric>('tokens');
  const [kind, setKind] = useState<PlotKind>('bar');
  const { summary, starts, stepMs } = data;
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  const currency = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 });
  const format = (key: UsageMetric, value: number | null, axis = false) => {
    if (value === null) return '—';
    switch (key) {
      case 'cost': return currency.format(value);
      case 'speed': return number.format(value) + (axis ? '' : t('insights.usage.speedUnit'));
      case 'firstText': return number.format(value / 1000) + (axis ? '' : t('insights.usage.secondsUnit'));
      case 'traffic': {
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        const order = Math.min(units.length - 1, value < 1 ? 0 : Math.floor(Math.log(value) / Math.log(1024)));
        return `${number.format(value / 1024 ** order)} ${units[order]}`;
      }
      default: return compact.format(value);
    }
  };
  const groupName = (group: UsageBreakdown) => {
    if (data.dimension === 'agent' && group.agentId) return agentName(group.agentId);
    const model = group.model ? modelName(group.model) : t('insights.usage.unknownModel');
    if (data.dimension === 'model') return model;
    const provider = group.provider ?? (group.agentId ? t('insights.usage.localRoute', { name: agentName(group.agentId) })
      : t('insights.usage.unknownProvider'));
    return data.dimension === 'provider' ? provider : `${model} / ${provider}`;
  };
  const amount = (item: UsageMeasure) => item.value === null ? null : t('insights.usage.samples', { count: item.samples });
  const find = (key: UsageMetric) => summary.metrics[key].value;
  const tokens = [summary.inputTokens, summary.outputTokens, summary.cachedTokens];
  const tokenLabels = [t('insights.usage.inputTokens'), t('insights.usage.outputTokens'), t('insights.usage.cachedTokens')];
  const overview = [
    { id: 'tokens', label: t('insights.usage.tokens'), value: format('tokens', find('tokens')),
      details: tokens.flatMap((value, i) => value === null ? [] : [`${tokenLabels[i]} ${format('tokens', value)}`]) },
    { id: 'requests', label: t('insights.usage.totalCalls'), value: format('requests', find('requests')),
      details: [t('insights.usage.failures', { count: summary.failed }),
        ...(summary.running ? [t('insights.usage.pendingCalls', { count: summary.running })] : [])] },
    { id: 'cost', label: t('insights.usage.cost'), value: format('cost', find('cost')),
      details: [amount(summary.metrics.cost),
        summary.credits == null ? null : `Qoder ${t('chat.turnUsage.qoderCredits', { count: number.format(summary.credits) })}`,
        summary.workbuddyCredits == null ? null : `WorkBuddy ${t('chat.turnUsage.qoderCredits', { count: number.format(summary.workbuddyCredits) })}`,
        summary.estimatedCostUsd == null ? null : t('insights.usage.estimate', { value: currency.format(summary.estimatedCostUsd) })] },
    { id: 'cache', label: t('insights.usage.cacheRate'), value: summary.cacheHitRate.value === null ? '—' : percent.format(summary.cacheHitRate.value),
      details: [amount(summary.cacheHitRate)] },
    { id: 'speed', label: t('insights.usage.speed'), value: format('speed', find('speed')),
      details: [amount(summary.metrics.speed), find('firstText') === null ? null
        : t('insights.usage.meanFirstText', { value: format('firstText', find('firstText')), count: summary.metrics.firstText.samples })] },
  ];
  const groups = [...data.groups].sort((a, b) => (b.summary.metrics[metric].value ?? -1) - (a.summary.metrics[metric].value ?? -1)
    || b.summary.metrics.requests.samples - a.summary.metrics.requests.samples || a.id.localeCompare(b.id));
  const series = selectionSeries(groups, metric, groupName, t('insights.usage.otherGroups'), starts.length);
  const groupMaximum = isUsageAverage(metric) ? groups[0]?.summary.metrics[metric].value : find(metric);

  return <section className="usage-analytics" aria-label={t('insights.usage.trend')}>
    <dl className="usage-kpis">
      {overview.map(item => <div key={item.id} data-usage-kpi={item.id}>
        <dt>{item.label}</dt><dd className="usage-kpi-value"
          title={item.id === 'tokens' ? t('insights.usage.tokenCoverage') : undefined}>{item.value}</dd>
        {item.id === 'cache' && summary.cacheHitRate.value !== null && <dd className="usage-ratio" aria-hidden="true">
          <span style={{ width: `${summary.cacheHitRate.value * 100}%` }} /></dd>}
        {item.details.some(Boolean) && <dd className="usage-kpi-detail">{item.details.filter(Boolean).map(detail => <span key={detail}>{detail}</span>)}</dd>}
      </div>)}
    </dl>
    <div className="usage-trend">
      <header className="usage-trend-header">
        <h2>{t('insights.usage.trend')}</h2>
        <div className="usage-trend-controls">
          <div className="usage-segments" role="group" aria-label={t('insights.usage.metricChoice')}>
            {USAGE_METRICS.map(key => <button type="button" key={key} aria-pressed={metric === key}
              data-usage-metric={key} onClick={() => setMetric(key)}>{t(METRIC_LABELS[key])}</button>)}
          </div>
          <div className="usage-segments usage-chart-styles" role="group" aria-label={t('insights.usage.chartStyle')}>
            <button type="button" aria-pressed={kind === 'bar'} title={t('insights.usage.barChart')}
              aria-label={t('insights.usage.barChart')} onClick={() => setKind('bar')}><BarChart3 size={16} /></button>
            <button type="button" aria-pressed={kind === 'line'} title={t('insights.usage.lineChart')}
              aria-label={t('insights.usage.lineChart')} onClick={() => setKind('line')}><ChartNoAxesCombined size={16} /></button>
          </div>
        </div>
      </header>
      <div className="usage-trend-body">
        <div className="usage-chart-panel">
          {series.length ? <UsagePlot starts={starts} stepMs={stepMs} series={series} kind={kind} metric={metric} format={format} />
            : <p className="usage-chart-empty" role="status">{t('insights.usage.metricMissing')}</p>}
          <div className="usage-chart-note">
            {metric === 'traffic' ? t('insights.usage.trafficScope')
              : isUsageAverage(metric) ? t('insights.usage.averageScope') : amount(summary.metrics[metric])}
            {series.some(item => item.id === 'other') && <span className="usage-other-key">
              <i style={{ background: 'var(' + groupColor(LEADING_GROUPS) + ')' }} />{t('insights.usage.otherGroups')}</span>}
          </div>
        </div>
        <div className="usage-breakdown">
          <div className="usage-segments" role="group" aria-label={t('insights.usage.groupBy')}>
            {USAGE_DIMENSIONS.map(key => <button type="button" key={key} aria-pressed={dimension === key}
              data-usage-dimension={key} onClick={() => onDimension(key)}>{t(DIMENSION_LABELS[key])}</button>)}
          </div>
          <ol className="usage-breakdown-list" data-usage-breakdown={data.dimension}>
            {groups.map((group, i) => {
              const name = groupName(group);
              const groupMetrics = group.summary.metrics;
              const value = groupMetrics[metric].value;
              const share = value !== null && groupMaximum ? Math.min(100, value / groupMaximum * 100) : null;
              const secondary = [metric === 'requests' ? null : t('insights.usage.requestCount', { count: groupMetrics.requests.samples }),
                metric === 'cost' || groupMetrics.cost.value === null ? null : format('cost', groupMetrics.cost.value),
                metric === 'speed' || groupMetrics.speed.value === null ? null : format('speed', groupMetrics.speed.value),
                group.summary.cacheHitRate.value === null ? null : t('insights.usage.cacheDetail', { value: percent.format(group.summary.cacheHitRate.value) }),
                metric === 'firstText' || groupMetrics.firstText.value === null ? null :
                  t('insights.usage.groupFirstText', { value: format('firstText', groupMetrics.firstText.value) })].filter(Boolean);
              return <li key={group.id}><button type="button" className="usage-breakdown-row" title={name}
                onClick={() => onGroup(group.id)} disabled={data.dimension !== dimension} aria-pressed={selectedGroup === group.id}
                aria-controls="usage-request-list" data-usage-group={group.id}>
                <span className="usage-breakdown-label"><i style={{ background: 'var(' + groupColor(i) + ')' }} />
                  <strong>{name}</strong><b>{format(metric, value)}</b></span>
                {share !== null && <span className="usage-ratio" aria-hidden="true"><span style={{ width: `${share}%`, background: 'var(' + groupColor(i) + ')' }} /></span>}
                {secondary.length > 0 && <span className="usage-breakdown-detail">{secondary.map(detail => <span key={detail}>{detail}</span>)}</span>}
              </button></li>;
            })}
          </ol>
        </div>
      </div>
    </div>
  </section>;
}
