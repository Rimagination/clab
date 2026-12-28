import type { ProviderFailure } from './turn-provider-receipt';

export const USAGE_WINDOWS = [1, 7, 30, 90, 365] as const;
export type UsagePeriod = 'auto' | 'day' | 'week' | 'month';
export type UsageScope = 'all' | 'clab' | 'local';
export type UsageWindow = (typeof USAGE_WINDOWS)[number];
export const USAGE_DIMENSIONS = ['model', 'modelProvider', 'provider', 'agent'] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];
export const USAGE_METRICS = ['tokens', 'cost', 'requests', 'speed', 'firstText', 'traffic'] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

export interface UsageMeasure {
  value: number | null;
  samples: number;
}

export type UsageMeasures = Record<UsageMetric, UsageMeasure>;

export function isUsageAverage(metric: UsageMetric): boolean {
  return metric === 'speed' || metric === 'firstText';
}

interface UsageRoute {
  provider: string | null;
  host: string | null;
  model: string | null;
  modelReported: boolean;
}

export interface UsageRequest extends UsageRoute {
  id: string;
  agentId: string;
  started: number;
  status: string;
  requestedModel: string | null;
  sessionKind: 'direct' | 'group' | null;
  failure: ProviderFailure['kind'] | null;
  durationMs: number | null;
  firstTextMs: number | null;
  tokensPerSecond: number | null;
  tokens: number | null;
  inputTokens: number | null;
  generatedTokens: number | null;
  cacheHitRate: number | null;
  costUsd: number | null;
  trafficBytes: number | null;
  estimatedCostUsd?: number | null;
  workbuddyCredits?: number | null;
  durationKind?: 'api' | 'elapsed';
  qoderCredits: number | null;
  qoderSessionCredits: number | null;
  tokensOmitted: boolean;
}

export interface UsageChannel extends UsageRoute {
  id: string;
  agentId: string | null;
  calls: number;
  rateLimited: number;
  firstTextMs: number | null;
  firstTextSamples: number;
  tokensPerSecond: number | null;
  speedSamples: number;
}

export type LocalUsageState = 'available' | 'initializing' | 'backfilling' | 'syncing' | 'ready' | 'empty' | 'partial' | 'failed';

export interface UsageDashboard {
  localState?: LocalUsageState;
  imported: number;
  channels: UsageChannel[];
  requests: UsageRequest[];
  models: string[];
  total: number;
  analysis: UsageAnalysis;
}

export interface UsageSummary {
  metrics: UsageMeasures;
  failed: number;
  running: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheHitRate: UsageMeasure;
  credits: number | null;
  workbuddyCredits?: number | null;
  estimatedCostUsd?: number | null;
}

export interface UsageBreakdown extends UsageRoute {
  id: string;
  agentId: string | null;
  summary: UsageSummary;
  buckets: Array<UsageMeasures | null>;
}

export interface UsageAnalysis {
  dimension: UsageDimension;
  summary: UsageSummary;
  starts: number[];
  stepMs: number;
  groups: UsageBreakdown[];
}
