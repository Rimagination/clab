import { measuredTps } from '../shared/output-speed.js';
import db from './db.js';
import { localHistory } from './library/history-metrics.js';
import { parseProviderReceipt } from './turn-records.js';
import { attributeUsage } from './usage-attribution.js';
import { turnUsageDuration, usageValue } from '../shared/turn-usage.js';
import { isUsageAverage, USAGE_METRICS, type UsageBreakdown, type UsageChannel, type UsageDashboard,
  type UsageDimension, type UsageMeasures, type UsageMetric, type UsageRequest, type UsageSummary, type UsageWindow, type UsageScope } from '../shared/usage-dashboard.js';

const RECENT_LIMIT = 50;
type Row = { imported?: boolean; estimatedCostUsd?: number; workbuddyCredits?: number; durationKind?: UsageRequest['durationKind']; id: string; agent_id: string; model: string | null; status: string; started: number; ended: number | null;
  duration_ms: number | null; tokens: number | null; first_text_ms: number | null; text_span_ms: number | null;
  output_tokens: number | null; input_tokens: number | null; generated_tokens: number | null; cached_input_tokens: number | null;
  session_kind: string | null; message_model: string | null; native_id: string | null;
  cost_usd: number | null; traffic_bytes: number | null; provider_receipt: string | null;
  qoder_credits: number | null; qoder_session_credits: number | null; tokens_omitted: number };

function median(samples: number[]) {
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  return (samples[Math.floor((samples.length - 1) / 2)] + samples[Math.floor(samples.length / 2)]) / 2;
}

type Samples = Record<UsageMetric, { sum: number; count: number }>;

function samples(): Samples {
  return {
    tokens: { sum: 0, count: 0 }, cost: { sum: 0, count: 0 }, requests: { sum: 0, count: 0 },
    speed: { sum: 0, count: 0 }, firstText: { sum: 0, count: 0 }, traffic: { sum: 0, count: 0 },
  };
}

function addSamples(bag: Samples, values: Record<UsageMetric, number | null>) {
  for (const metric of USAGE_METRICS) {
    const value = values[metric];
    if (value === null) continue;
    bag[metric].sum += value;
    bag[metric].count++;
  }
}

function measures(bag: Samples): UsageMeasures {
  return Object.fromEntries(USAGE_METRICS.map(metric => {
    const { sum, count } = bag[metric];
    return [metric, { value: count ? isUsageAverage(metric) ? sum / count : sum : null, samples: count }];
  })) as UsageMeasures;
}

function totals() {
  return {
    samples: samples(), failed: 0, running: 0, matchedInput: 0, matchedCache: 0, cacheSamples: 0,
    inputTokens: null as number | null, outputTokens: null as number | null, cachedTokens: null as number | null,
    credits: null as number | null, workbuddyCredits: null as number | null, estimatedCostUsd: null as number | null,
  };
}

function addTotals(total: ReturnType<typeof totals>, row: UsageRequest, cached: number | null,
  values: Record<UsageMetric, number | null>) {
  addSamples(total.samples, values);
  if (row.status === 'error') total.failed++;
  if (row.status === 'running') total.running++;
  if (row.inputTokens !== null) total.inputTokens = (total.inputTokens ?? 0) + row.inputTokens;
  if (row.generatedTokens !== null) total.outputTokens = (total.outputTokens ?? 0) + row.generatedTokens;
  if (cached !== null) total.cachedTokens = (total.cachedTokens ?? 0) + cached;
  if (row.workbuddyCredits != null) total.workbuddyCredits = (total.workbuddyCredits ?? 0) + row.workbuddyCredits;
  if (row.estimatedCostUsd != null) total.estimatedCostUsd = (total.estimatedCostUsd ?? 0) + row.estimatedCostUsd;
  if (row.qoderCredits !== null) total.credits = (total.credits ?? 0) + row.qoderCredits;
  const input = row.inputTokens ?? 0;
  if (input > 0 && cached !== null && cached <= input) {
    total.matchedInput += input;
    total.matchedCache += cached;
    total.cacheSamples++;
  }
}

function summary(total: ReturnType<typeof totals>): UsageSummary {
  const { inputTokens, outputTokens, cachedTokens, credits, failed, running, matchedInput, matchedCache, cacheSamples } = total;
  return { inputTokens, outputTokens, cachedTokens, credits, failed, running,
    workbuddyCredits: total.workbuddyCredits, estimatedCostUsd: total.estimatedCostUsd, metrics: measures(total.samples),
    cacheHitRate: { value: matchedInput ? matchedCache / matchedInput : null, samples: cacheSamples } };
}

function breakdownKey(dimension: UsageDimension, row: UsageRequest): Omit<UsageBreakdown, 'summary' | 'buckets'> {
  const byProvider = dimension === 'provider' || dimension === 'modelProvider';
  const model = dimension === 'model' || dimension === 'modelProvider' ? row.model : null;
  const provider = byProvider ? row.provider ?? row.host : null;
  const agentId = dimension === 'agent' || (byProvider && !provider) ? row.agentId : null;
  return { id: JSON.stringify([model, provider, agentId]), agentId, model, provider, host: null, modelReported: Boolean(model && row.modelReported) };
}

function periodStart(time: number, period: string) {
  const d = new Date(time);
  d.setHours(0,0,0,0);
  if (period === 'month') d.setDate(1);
  if (period === 'week') d.setDate(d.getDate() - (d.getDay()+6)%7);
  return d.getTime();
}

export function readUsageDashboard(days: UsageWindow, model: string | undefined, channel: string | undefined,
  now = Date.now(), dimension: UsageDimension = 'model', selectedGroup?: string, scope: UsageScope = 'all',
  period: import('../shared/usage-dashboard.js').UsagePeriod = 'auto'): UsageDashboard {
  const start = now - days * 86_400_000;
  if (period === 'auto' && days > 30) period = days === 90 ? 'week' : 'month';
  const stepMs = (period !== 'auto' ? 24 : days === 1 ? 1 : days === 7 ? 12 : 24) * 3_600_000;
  const first = Math.floor(start / stepMs) * stepMs;
  const starts: number[] = [];
  if (period === 'auto') {
    for (let at=first; at<=now; at+=stepMs) starts.push(at);
  } else {
    // Use calendar boundaries even on DST changes and variable-length months.
    const d = new Date(periodStart(start,period));
    while (d.getTime()<=now) {
      starts.push(d.getTime());
      if (period === 'month') d.setMonth(d.getMonth()+1);
      else d.setDate(d.getDate()+(period === 'week' ? 7 : 1));
    }
  }
  const indices = new Map(starts.map((at,i)=>[at,i]));
  const rows: Row[] = scope === 'local' ? [] : db.prepare(`SELECT u.id, u.agent_id, u.model, u.status, u.started, u.ended, u.duration_ms, u.tokens,
    u.provider_receipt, u.first_text_ms, u.text_span_ms, u.output_tokens, u.input_tokens, u.generated_tokens, u.cached_input_tokens,
    m.model AS message_model, CASE WHEN s.kind='direct' AND s.agent_id=u.agent_id THEN s.sdk_session_id END AS native_id,
    s.kind AS session_kind, COALESCE(u.cost_usd, m.cost) AS cost_usd, u.traffic_bytes, u.qoder_credits, u.qoder_session_credits, u.tokens_omitted
    FROM turn_usage u LEFT JOIN messages m ON m.id=u.message_id AND m.session_id=u.session_id
    LEFT JOIN sessions s ON s.id=u.session_id
    WHERE u.started BETWEEN ? AND ? AND u.status <> 'skipped' ORDER BY u.started DESC, u.id DESC`)
    .all(start, now) as unknown as Row[];
  if (scope !== 'clab') {
    const local = localHistory(db);
    for (const t of [...local.turns, ...local.receipts]) {
      if (t.at == null || t.at < start || t.at > now) continue;
      rows.push({
        imported: true, id: t.id, agent_id: t.agent, status: 'aggregate' in t && t.aggregate ? 'session-total'
          : t.id.startsWith('native-') ? 'native-call' : 'replied', session_kind: 'direct', started: t.at, ended: null,
        model: t.model ?? null, duration_ms: t.durationMs ?? null, tokens: t.tokens ?? null, cost_usd: t.costUsd ?? null,
        input_tokens: t.input ?? null, generated_tokens: t.output ?? null, cached_input_tokens: t.cached ?? null,
        traffic_bytes: null, provider_receipt: null, first_text_ms: null, text_span_ms: null, output_tokens: null,
        estimatedCostUsd: t.estimatedCostUsd, workbuddyCredits: t.workbuddyCredits, durationKind: t.durationKind,
        native_id: null, message_model: null, qoder_credits: t.qoderCredits ?? null, qoder_session_credits: null, tokens_omitted: 0,
      });
    }
    rows.sort((a, b) => b.started - a.started || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  }

  const models = new Set<string>();
  const groups = new Map<string, { route: UsageChannel; first: number[]; speed: number[] }>();
  const requests: UsageRequest[] = [];
  const overview = totals();
  const breakdown = new Map<string, { key: ReturnType<typeof breakdownKey>; total: ReturnType<typeof totals>; buckets: Map<number, Samples> }>();
  let total = 0, imported = 0;
  for (const row of rows) {
    const recorded = parseProviderReceipt(row.provider_receipt);
    if (recorded?.notCalled) continue;
    // A historical reply must not inherit today's model or provider binding.
    const receipt: ReturnType<typeof attributeUsage> = row.imported
      ? { reportedModel: row.model ?? undefined } : attributeUsage(row, recorded);
    const provider = receipt?.providerName ?? null;
    const host = receipt?.providerHost ?? null;
    const modelReported = Boolean(receipt?.reportedModel);
    const requestedModel = receipt.requestedModel ?? null;
    const routeModel = receipt?.reportedModel ?? requestedModel;
    if (routeModel) models.add(routeModel);
    if (model && routeModel !== model) continue;

    const agentId = provider || host ? null : row.agent_id;
    const id = JSON.stringify([provider, host, agentId, routeModel]);
    let group = groups.get(id);
    if (!group) {
      group = { route: { id, provider, host, model: routeModel, modelReported, agentId, calls: 0, rateLimited: 0,
        firstTextMs: null, firstTextSamples: 0, tokensPerSecond: null, speedSamples: 0 }, first: [], speed: [] };
      groups.set(id, group);
    }
    if (row.status !== 'session-total') group.route.calls++;
    group.route.modelReported ||= modelReported;
    const failure = receipt?.failure?.kind ?? null;
    if (failure === 'rate-limit') group.route.rateLimited++;
    const firstTextMs = usageValue(row.first_text_ms);
    const tokensPerSecond = measuredTps(row.status, row.output_tokens, row.text_span_ms) ?? null;
    if (row.status === 'ok' && firstTextMs !== null) group.first.push(firstTextMs);
    if (tokensPerSecond !== null) group.speed.push(tokensPerSecond);

    if (channel && id !== channel) continue;
    const inputTokens = usageValue(row.input_tokens);
    const cached = usageValue(row.cached_input_tokens);
    const cacheHitRate = inputTokens !== null && inputTokens > 0 && cached !== null && cached <= inputTokens
      ? cached / inputTokens : null;
    const sessionKind = row.session_kind === 'direct' || row.session_kind === 'group' ? row.session_kind : null;
    const request: UsageRequest = {
      id: row.id, agentId: row.agent_id, provider, host, model: routeModel, modelReported, requestedModel, sessionKind,
      started: row.started, status: row.status, failure,
      durationMs: turnUsageDuration({ status: row.status, started: row.started, ended: row.ended, durationMs: row.duration_ms }),
      firstTextMs, tokensPerSecond, tokens: row.tokens_omitted === 1 ? null : usageValue(row.tokens), costUsd: usageValue(row.cost_usd),
      trafficBytes: usageValue(row.traffic_bytes), durationKind: row.durationKind,
      estimatedCostUsd: usageValue(row.estimatedCostUsd), workbuddyCredits: usageValue(row.workbuddyCredits),
      qoderCredits: usageValue(row.qoder_credits), tokensOmitted: row.tokens_omitted === 1,
      qoderSessionCredits: usageValue(row.qoder_session_credits),
      inputTokens, generatedTokens: usageValue(row.generated_tokens), cacheHitRate,
    };
    const key = breakdownKey(dimension, request);
    if (selectedGroup && key.id !== selectedGroup) continue;
    total++;
    if (row.imported) imported++;
    if (requests.length < RECENT_LIMIT) requests.push(request);

    const values = { tokens: request.tokens, cost: request.costUsd, requests: row.status === 'session-total' ? null : 1, speed: request.tokensPerSecond,
      firstText: row.status === 'ok' ? firstTextMs : null, traffic: request.trafficBytes };
    addTotals(overview, request, cached, values);
    let segment = breakdown.get(key.id);
    if (!segment) {
      segment = { key, total: totals(), buckets: new Map() };
      breakdown.set(key.id, segment);
    }
    segment.key.modelReported ||= key.modelReported;
    addTotals(segment.total, request, cached, values);
    const index = period === 'auto' ? Math.floor((row.started - first) / stepMs)
      : indices.get(periodStart(row.started,period))!;
    let bucket = segment.buckets.get(index);
    if (!bucket) {
      bucket = samples();
      segment.buckets.set(index, bucket);
    }
    addSamples(bucket, values);
  }

  const channels = [...groups.values()].map(({ route, first, speed }) => ({ ...route,
    firstTextMs: median(first), firstTextSamples: first.length, tokensPerSecond: median(speed), speedSamples: speed.length,
  })).sort((a, b) => b.calls - a.calls);
  const segments = [...breakdown.values()].map(({ key, total: segmentTotal, buckets }) => ({
    ...key, summary: summary(segmentTotal),
    buckets: starts.map((_, index) => {
      const bucket = buckets.get(index);
      return bucket ? measures(bucket) : null;
    }),
  }));
  return { channels, requests, imported, models: [...models].sort((a, b) => a.localeCompare(b)), total,
    analysis: { dimension, summary: summary(overview), groups: segments, starts, stepMs } };
}
