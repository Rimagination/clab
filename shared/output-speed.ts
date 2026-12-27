/** Only use an output counter paired with a measured text interval. */
export function measuredTps(status: string, output?: number | null, spanMs?: number | null) {
  if (status !== 'ok' || !output || !Number.isFinite(output) || output <= 0 ||
      !spanMs || !Number.isFinite(spanMs) || spanMs < 1) return undefined;
  return output * 1000 / spanMs;
}

export function totalTps(items: { liveTps?: number }[]) {
  const total = items.reduce((sum, item) => sum + (item.liveTps ?? 0), 0);
  return total > 0 ? total : undefined;
}

export function formatTps(value?: number) {
  if (!value || !Number.isFinite(value) || value < 0) return '';
  const n = value < 0.1 ? '<0.1' : value < 100 ? value.toFixed(1) : Math.round(value).toString();
  return n + ' TPS';
}

/** Keep the numeric part within four glyphs. The expanded monitor uses formatTps. */
export function formatBallTps(value?: number): string {
  if (!value || !Number.isFinite(value) || value < 0) return '';
  if (value < 0.1) return '<0.1';
  if (value < 99.95) return value.toFixed(1);
  if (value < 999.5) return String(Math.round(value));
  if (value >= 999_500_000) return '≥1G';
  const thousands = value < 999_500;
  const scaled = value / (thousands ? 1_000 : 1_000_000);
  const rounded = scaled < 10 ? Math.round(scaled * 10) / 10 : Math.round(scaled);
  return rounded + (thousands ? 'k' : 'M');
}

/** Rolling estimate for incremental answer text. Retain counts only. The first
 * chunk has no known start time, so exclude its size from the measured deltas. */
export class LiveOutputRate {
  private points: { at: number; total: number }[] = [];

  reset() { this.points = []; }

  append(text: string, at: number) {
    if (!text) return;
    const last = this.points.at(-1);
    if (last && (at - last.at > 2500 || at < last.at)) this.reset();
    // Match the existing Clab text estimate, but do not round each chunk.
    let units = 0;
    for (const ch of text) units += /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(ch) ? 8 : 3;
    const total = (this.points.at(-1)?.total ?? 0) + units / 12;
    if (last && this.points.length && at - last.at < 80) last.total = total;
    else this.points.push({ at, total });
    while (this.points.length && at - this.points[0].at > 5000) this.points.shift();
  }

  read(now: number) {
    const first = this.points[0], last = this.points.at(-1);
    if (!last || this.points.length < 3 || last.at - first.at < 600 || now - last.at > 2500) return;
    return Math.round((last.total - first.total) * 10000 / Math.max(last.at - first.at, now - first.at)) / 10;
  }
}
