export interface TurnUsageEntry {
  status: string;
  started?: number | null;
  ended?: number | null;
  durationMs?: number | null;
  tokens?: number | null;
  tokensOmitted?: boolean;
  qoderCredits?: number | null;
  qoderSessionCredits?: number | null;
}

export interface TokenBreakdown {
  input?: number;
  generated?: number;
  cachedInput?: number;
}

export interface TurnUsageReport {
  meter?: import('./chat-meter.js').CallMeter;
  durationMs?: number;
  cost?: number;
  tokens?: number;
  tokensOmitted?: boolean;
  qoderCredits?: number;
  qoderSessionCredits?: number;
  /** Token count paired with the observed text span for throughput. */
  outputTokens?: number;
  textSpanMs?: number;
  /** Request and response body bytes observed by the HTTP adapter. */
  trafficBytes?: number;
  tokenBreakdown?: TokenBreakdown;
}

export interface TurnUsageTotals {
  calls: number;
  pending: number;
  missingTokens: number;
  omittedTokens: number;
  missingDuration: number;
  tokens: number | null;
  durationMs: number | null;
  qoderCredits: number | null;
  qoderSessionCredits: number | null;
}

export interface GroupTurnUsage {
  id: string;
  promptId?: string;
  messageIds: string[];
  elapsedMs: number | null;
  approximate: boolean;
  history: boolean;
  running: boolean;
  totals: TurnUsageTotals;
  agents: Array<TurnUsageTotals & { agentId: string }>;
  calls?: Array<TurnUsageEntry & { id: string; agentId: string; phase?: string; providerReceipt?: TurnProviderReceipt }>;
  routingNotes?: string[];
}

export function usageValue(value?: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function turnUsageDuration(entry: TurnUsageEntry): number | null {
  return entry.started != null && entry.ended != null
    ? usageValue(entry.ended - entry.started) ?? usageValue(entry.durationMs)
    : usageValue(entry.durationMs);
}

export function sumTurnUsage(entries: readonly TurnUsageEntry[]): TurnUsageTotals {
  let tokens: number | null = null;
  let durationMs: number | null = null;
  let pending = 0;
  let missingTokens = 0;
  let omittedTokens = 0;
  let missingDuration = 0;
  let calls = 0;
  let qoderCredits: number | null = null;
  let qoderSessionCredits: number | null = null;
  for (const entry of entries) {
    if (entry.status === 'skipped') continue;
    calls++;
    const reported = usageValue(entry.tokens);
    const credits = usageValue(entry.qoderCredits);
    const elapsed = turnUsageDuration(entry);
    if (reported !== null) tokens = (tokens ?? 0) + reported;
    if (credits !== null) qoderCredits = (qoderCredits ?? 0) + credits;
    qoderSessionCredits = usageValue(entry.qoderSessionCredits) ?? qoderSessionCredits;
    if (elapsed !== null) durationMs = (durationMs ?? 0) + elapsed;
    if (entry.status === 'running') pending++;
    else {
      if (reported === null) {
        if (entry.tokensOmitted) omittedTokens++;
        else missingTokens++;
      }
      if (elapsed === null) missingDuration++;
    }
  }
  return { calls, pending, missingTokens, omittedTokens, missingDuration, tokens, durationMs, qoderCredits, qoderSessionCredits };
}
import type { TurnProviderReceipt } from './turn-provider-receipt.js';

