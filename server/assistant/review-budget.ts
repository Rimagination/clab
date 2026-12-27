import db from '../db.js';

// One reservation per day across ALL sources, automatic/manual triggers,
// model failures, and process restarts. Keep this ledger on learning reset.
export const maxReviewChars = 6000;
db.exec(`CREATE TABLE IF NOT EXISTS assistant_review_budget (
  day INTEGER PRIMARY KEY, started INTEGER NOT NULL, chars INTEGER NOT NULL
)`);

export function dayBounds(now: number) {
  const date = new Date(now);
  const start = date.setHours(0, 0, 0, 0);
  return { start, end: date.setDate(date.getDate() + 1) };
}

export function reviewBudget(now: number) {
  const { start, end } = dayBounds(now);
  const meter = db.prepare('SELECT chars FROM assistant_review_budget WHERE day=?').get(start);
  // Count invocations made by the previous build, including unsuccessful ones.
  const usage = db.prepare(`SELECT count(*) calls, sum(tokens) tokens FROM turn_usage
    WHERE phase='personal-review' AND started>=? AND started<?`).get(start,end)!;
  return { used: !!meter || !!usage.calls, calls: Math.max(meter ? 1 : 0, Number(usage.calls)),
    chars: meter ? Number(meter.chars) : undefined, maxChars: maxReviewChars,
    tokens: usage.tokens == null ? undefined : Number(usage.tokens), resets: end };
}

export function reserveReview(now: number, prompt: string) {
  if (!prompt || prompt.length > maxReviewChars) throw new Error('复盘输入超过上限');
  if (reviewBudget(now).used) return false;
  return !!db.prepare('INSERT OR IGNORE INTO assistant_review_budget VALUES(?,?,?)')
    .run(dayBounds(now).start, now, prompt.length).changes;
}
