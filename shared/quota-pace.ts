import type { AgentQuotaGroup, QuotaWindow } from './agent-quota';

export type Pace = {
  remaining: number;
  checked: number;
  reset: number;
  perHour?: number;
  minutesLeft?: number;
  risk: boolean;
};
type Sample = { at: number; value: number };
const minute = 60_000;

// Each dashboard refresh supplies actual provider readings. Don't count cached
// repeats as elapsed consumption, or carry a rate across a refill or reset.
export class QuotaHistory {
  private history = new Map<string, Sample[]>();
  private forecasts = new WeakMap<QuotaWindow, Pace>();

  record(group: AgentQuotaGroup) {
    const checked = Date.parse(group.checkedAt);
    if (!Number.isFinite(checked)) return;
    const prefix = JSON.stringify([group.id]) + '/';
    for (const [key, samples] of this.history) {
      if (checked - samples[samples.length - 1].at > 60 * minute ||
          (key.startsWith(prefix) && group.reading.state !== 'available')) this.history.delete(key);
    }
    if (group.reading.state !== 'available') return;
    const seen = new Set<string>();
    for (const pool of group.reading.pools) for (const window of pool.windows) {
      const value = window.remainingPercent;
      const reset = Date.parse(window.resetsAt ?? '');
      if (window.boundary === 'expires' || !(reset > checked) || !Number.isFinite(value) || value < 0 || value > 100) continue;
      const key = prefix + JSON.stringify([group.accountId ?? group.accountLabel, group.source, pool.id,
        window.id ?? window.label, window.durationMinutes, reset]);
      if (seen.has(key)) continue;
      seen.add(key);
      let samples = this.history.get(key) ?? [];
      const last = samples[samples.length - 1];
      if (last && checked < last.at) continue;
      if (last && (value > last.value || checked - last.at > 15 * minute)) samples = [];
      samples = samples.filter(p => checked - p.at <= 30 * minute && p.at !== checked);
      samples.push({ at: checked, value });
      this.history.set(key, samples);
      const span = checked - samples[0].at;
      const used = samples[0].value - value;
      const pace: Pace = { checked, reset, remaining: value, risk: value === 0 };
      if (span >= 2 * minute && used > 0 && samples.length >= 3) {
        pace.perHour = used * 60 * minute / span;
        pace.minutesLeft = value * span / (used * minute);
        pace.risk = checked + pace.minutesLeft * minute < reset;
      }
      this.forecasts.set(window, pace);
    }
  }

  get(window: QuotaWindow) { return this.forecasts.get(window); }
}
