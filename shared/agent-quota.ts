export interface QuotaWindow {
  id?: string;
  /** Only these model families consume this window. */
  models?: string[];
  remainingCount?: number;
  limitCount?: number;
  remainingPercent: number;
  durationMinutes: number | null;
  resetsAt: string | null;
  label?: string;
  boundary?: 'expires';
}

export interface QuotaPool {
  models?: string[];
  /** A separate allowance with no verified model or fallback relationship. */
  independent?: boolean;
  id: string;
  name: string | null;
  windows: QuotaWindow[];
  credits: string | null;
  balance?: { amount: number; currency: 'CNY' | 'USD' };
}

export type QuotaUnavailable =
  | 'needs-login'
  | 'api-key'
  | 'missing-cli'
  | 'no-data'
  | 'no-plan'
  | 'needs-workspace-trust'
  | 'outdated-cli'
  | 'credential-locked'
  | 'external-provider'
  | 'access-denied'
  | 'read-failed';

export type QuotaReading =
  | { state: 'available'; pools: QuotaPool[] }
  | { state: QuotaUnavailable; detail?: string };

export interface AgentQuotaGroup {
  accountId?: string;
  providerId?: string;
  active?: boolean;
  kind?: 'api' | 'subscription';
  id: string;
  agentIds: string[];
  accountLabel: string;
  source?: string;
  checkedAt: string;
  reading: QuotaReading;
}

export const QUOTA_AGENT_IDS = [
  'codex', 'claude', 'workbuddy', 'qoder', 'qoder-cn', 'zcode', 'antigravity', 'opencode',
  'kimicli', 'minimax-code',
] as const;

export function quotaModels(name: string) {
  return name.toLowerCase().match(/\b(?:claude|gemini|gpt|sonnet|opus|haiku|pro|flash)\b/g) ?? [];
}

/** Select constraints for one route. An unrelated empty pool cannot block it. */
export function applicableWindows(group: AgentQuotaGroup, model = '', now = Date.now()): QuotaWindow[] {
  if (group.reading.state !== 'available' || group.active === false) return [];
  const tokens = model.toLowerCase().split(/[^a-z0-9]+/);
  const matches = (scope?: string[]) => !scope?.length || scope.some(name =>
    name.toLowerCase() === model.toLowerCase() || tokens.includes(name.toLowerCase()));
  const pools = group.reading.pools.filter(p => p.windows.length);
  return pools.flatMap(p => {
    if (p.independent && pools.length > 1 && !p.models?.length) return [];
    if (!matches(p.models)) return [];
    return p.windows.filter(w => matches(w.models) && (!w.resetsAt || Date.parse(w.resetsAt) > now)
      && Number.isFinite(w.remainingPercent) && w.remainingPercent >= 0 && w.remainingPercent <= 100);
  });
}
