/** A window is a point-in-time measurement, never the sum of billable calls. */
export interface WindowReading {
  kind: 'native' | 'request';
  used: number;
  size?: number;
  // Text estimates for the parts assembled by Clab. Never add these to billed tokens.
  parts?: { system: number; history: number; prompt: number };
}

export interface CallMeter {
  window?: WindowReading;
  compacted?: boolean;
  trimmed?: boolean;
  estimateUsd?: number;
}

export function nativeWindow(used: unknown, size: unknown): WindowReading | undefined {
  if (typeof used === 'number' && Number.isSafeInteger(used) && used >= 0 &&
      typeof size === 'number' && Number.isSafeInteger(size) && size > 0) return { kind: 'native', used, size };
}

/** Last request input remains useful even when a provider omits the limit. */
export function requestWindow(input: unknown, size: unknown): WindowReading | undefined {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0) return;
  return { kind: 'request', used: input, size: nativeWindow(input, size)?.size };
}

export interface UsageSum {
  calls: number;
  tokens?: number;
  tokenReports: number;
  input?: number;
  generated?: number;
  cached?: number;
  cacheBase?: number;
  cost?: number;
  estimated?: number;
  priced: number;
  credits?: number;
  compactions: number;
}
export interface MemberMeter extends UsageSum {
  id: string;
  model?: string;
  requested?: string;
  last?: CallMeter;
  speed?: number;
  history: { tokens?: number; used?: number; compacted?: boolean; model?: string }[];
}
export interface ChatMeter {
  total: UsageSum;
  members: MemberMeter[];
  suggestions?: UsageSum;
}
