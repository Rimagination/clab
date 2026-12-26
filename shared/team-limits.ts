export interface TeamLimits {
  concurrency: number;
  calls: number | null;
  tokens: number | null;
  usd: number | null;
  reserveUsd: number | null;
  economy: boolean;
}

export const defaultTeamLimits: TeamLimits = {
  concurrency: 3, calls: null, tokens: null, usd: null, reserveUsd: null, economy: true,
};

export interface TeamLimitView {
  limits: TeamLimits;
  scheduler: { capacity: number; effective: number; perAgent: number; active: number; waiting: number;
    sessionActive: number; sessionWaiting: number };
  forecast: { rounds: number; usd: number | null; tokens: number | null };
  latest?: { calls: number; tokens: number; usd: number; missingUSD: number; missingTokens: number };
  maxCalls: number;
}
