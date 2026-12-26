import type { Express } from 'express';
import db, { getSession } from './db.js';
import { localManagement } from './local-access.js';
import { teamScheduler } from './team-scheduler.js';
import { defaultTeamLimits, type TeamLimits, type TeamLimitView } from '../shared/team-limits.js';

db.exec('CREATE TABLE IF NOT EXISTS team_limits (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, value TEXT NOT NULL)');

export function groupCallLimit() {
  return Math.min(Math.max(Math.floor(Number(process.env.CLAB_GROUP_MAX_TURNS) || 8), 1), 30);
}

function validate(value: unknown): TeamLimits | undefined {
  if (!value || typeof value !== 'object') return;
  const { concurrency, calls, tokens, usd, reserveUsd, economy } = value as TeamLimits;
  const valid = (n: unknown, max: number, integer = true) => typeof n === 'number' && n > 0 && n <= max &&
    (integer ? Number.isSafeInteger(n) : n >= 0.000001);
  if (!valid(concurrency, 16) || (calls !== null && !valid(calls, 30)) || (tokens !== null && !valid(tokens, 100_000_000)) ||
      (usd !== null && !valid(usd, 100_000, false)) || (reserveUsd !== null && (!valid(reserveUsd, 100_000, false) ||
      usd === null || reserveUsd > usd)) || typeof economy !== 'boolean') return;
  return { concurrency, calls, tokens, usd, reserveUsd, economy };
}

function readLimits(id: string) {
  const row = db.prepare('SELECT value FROM team_limits WHERE session_id=?').get(id);
  if (!row) return { ...defaultTeamLimits };
  const limits = validate(JSON.parse(String(row.value)));
  if (!limits) throw new Error('群组预算记录异常，请在群设置重新保存');
  return limits;
}

type Totals = NonNullable<TeamLimitView['latest']>;
const totals = 'COUNT(*) AS calls, COALESCE(SUM(cost_usd),0) AS usd, COALESCE(SUM(tokens),0) AS tokens, ' +
  'COUNT(*)-COUNT(cost_usd) AS missingUSD, COUNT(*)-COUNT(tokens) AS missingTokens';

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a,b) => a-b);
  return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

export function teamLimitView(id: string): TeamLimitView {
  const history = db.prepare('SELECT ' + totals + " FROM turn_usage WHERE session_id=? AND phase IS NOT 'benchmark' AND status<>'skipped' " +
    "GROUP BY round_id HAVING SUM(status='running')=0 ORDER BY MAX(started) DESC, MAX(rowid) DESC LIMIT 10").all(id) as unknown as Totals[];
  return {
    limits: readLimits(id), latest: history[0], maxCalls: groupCallLimit(),
    forecast: { rounds: history.length, usd: median(history.filter(t => !t.missingUSD).map(t => t.usd)),
      tokens: median(history.filter(t => !t.missingTokens).map(t => t.tokens)) },
    scheduler: teamScheduler.status(id),
  };
}

export function registerTeamLimits(app: Express) {
  const path = '/api/team-limits/:id';
  app.use('/api/team-limits', localManagement);
  app.get(path, (req,res) => {
    if (getSession(req.params.id)?.kind !== 'group') return res.sendStatus(404);
    res.json(teamLimitView(req.params.id));
  });
  app.put(path, (req,res) => {
    const session = getSession(req.params.id);
    if (session?.kind !== 'group' || session.archived_at) return res.sendStatus(404);
    const limits = validate(req.body);
    if (!limits) return res.status(400).json({ error: '请核对协作预算和并发设置。' });
    db.prepare('INSERT INTO team_limits VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET value=excluded.value')
      .run(req.params.id, JSON.stringify(limits));
    res.json(teamLimitView(req.params.id));
  });
}

interface Estimate { usd: number | null; tokens: number }
interface Usage { costUSD?: number; tokens?: number; skipped?: boolean }

/** Admission is synchronous. Running calls hold estimates until replaced with
 * provider receipts. A resumed workflow reads the same round's durable ledger. */
export class TeamBudget {
  readonly limits: TeamLimits;
  private used: Totals;
  private reserved = { usd: 0, tokens: 0, calls: 0 };
  private estimates = new Map<string, Estimate>();
  private lastBlock?: string;
  private warned = false;

  constructor(private session: string, private round: string, private report: (message: string) => void) {
    this.limits = readLimits(session);
    this.used = db.prepare('SELECT ' + totals + " FROM turn_usage WHERE session_id=? AND round_id=? AND status<>'skipped'")
      .get(session, round) as unknown as Totals;
  }

  private estimate(agent: string, phase: string) {
    const key = JSON.stringify([agent, phase]);
    const cached = this.estimates.get(key);
    if (cached) return cached;
    const rows = db.prepare("SELECT phase,cost_usd,tokens FROM turn_usage WHERE session_id=? AND agent_id=? AND phase IS NOT 'benchmark' AND status='ok' " +
      'AND round_id<>? ORDER BY ended DESC, rowid DESC LIMIT 12').all(this.session, agent, this.round);
    const typical = (key: string) => {
      const values = (samePhase: boolean) => rows.flatMap(r => (!samePhase || r.phase === phase) &&
        typeof r[key] === 'number' && r[key] >= 0 ? [r[key]] : []);
      return median(values(true)) ?? median(values(false));
    };
    const sample = { usd: typical('cost_usd') ?? this.limits.reserveUsd, tokens: Math.ceil(typical('tokens') ?? 1024) };
    this.estimates.set(key, sample);
    return sample;
  }

  get pressure() {
    const { usd, tokens, calls, economy } = this.limits;
    return economy && ((usd !== null && this.used.usd + this.reserved.usd >= usd * 0.75) ||
      (tokens !== null && this.used.tokens + this.reserved.tokens >= tokens * 0.75) ||
      (calls !== null && this.used.calls + this.reserved.calls >= calls * 0.75));
  }

  get blocked() { return this.lastBlock; }

  /** A negative value means this candidate cannot be admitted under the
   * configured limits. Do not silently replace any user-directed member. */
  economyCost(agent: string): number | undefined {
    const { usd, tokens, economy } = this.limits;
    if (!economy || (usd === null && tokens === null)) return;
    const price = this.estimate(agent, 'work');
    const funds = usd === null ? Infinity : usd - this.used.usd - this.reserved.usd;
    const available = tokens === null ? Infinity : tokens - this.used.tokens - this.reserved.tokens;
    if ((usd !== null && (price.usd === null || price.usd > funds + 1e-9)) || price.tokens > available) return -1;
    if (!this.pressure) return 0;
    return (price.usd ?? 0) / Math.max(1e-6, funds) + price.tokens / Math.max(1, available);
  }

  reserve(agent: string, phase: string, prompt: string): { error: string } | { settle(usage: Usage): void } {
    const { usd, tokens, calls } = this.limits;
    const charge = usd !== null || tokens !== null ? this.estimate(agent, phase) : { usd: null, tokens: 0 };
    const projected = { usd: charge.usd ?? 0, tokens: Math.max(charge.tokens, Math.ceil(prompt.length / 3)) };
    const block = (message: string) => {
      if (this.lastBlock !== message) this.report(message);
      this.lastBlock = message;
      return { error: message };
    };
    if (calls !== null && this.used.calls + this.reserved.calls >= calls) return block('调用次数预算已用完，本次未发出。');
    if (usd !== null && this.used.missingUSD) return block('本轮有调用未报告费用，已暂停后续付费调用。');
    if (tokens !== null && this.used.missingTokens) return block('本轮有调用未报告 Token，已暂停后续调用。');
    if (usd !== null && charge.usd === null) return block('没有本群费用记录，请填写单次费用预估后再试。');
    if (usd !== null && (this.used.usd + this.reserved.usd >= usd ||
        this.used.usd + this.reserved.usd + projected.usd > usd + 1e-9)) return block('预计超出本轮美元预算，未发起调用。');
    if (tokens !== null && this.used.tokens + this.reserved.tokens + projected.tokens > tokens)
      return block('预计超出本轮 Token 预算，未发起调用。');
    this.reserved.usd += projected.usd;
    this.reserved.tokens += projected.tokens;
    this.reserved.calls++;
    let finished = false;
    return { settle: (usage: Usage) => {
      if (finished) return;
      finished = true;
      this.reserved.usd = Math.max(0, this.reserved.usd - projected.usd);
      this.reserved.tokens -= projected.tokens;
      this.reserved.calls--;
      if (usage.skipped) return;
      this.used.calls++;
      if (typeof usage.costUSD === 'number' && Number.isFinite(usage.costUSD) && usage.costUSD >= 0) this.used.usd += usage.costUSD;
      else this.used.missingUSD++;
      if (typeof usage.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens >= 0) this.used.tokens += usage.tokens;
      else this.used.missingTokens++;
      if ((usd !== null && this.used.usd > usd + 1e-9) || (tokens !== null && this.used.tokens > tokens))
        this.report('本次回执超过预留预算，已停止追加调用。');
      else if (!this.warned && this.pressure) {
        this.warned = true;
        this.report('预算已使用或预留至少 75%，后续自动分工优先节省用量，并减少并发。');
      }
    } };
  }
}

