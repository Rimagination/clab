import { measuredTps } from '../shared/output-speed.js';
import type { Express } from 'express';
import { summarizeChat, type MeterRow } from './chat-meter.js';
import db, { getSession, type DbMessage } from './db.js';
import { captureTurnWorkspace, readTurnChange, revertTurnChange, revertTurnEdits, setTurnReviewMark, turnChangeEditorTarget, turnEditSummary, turnFiles, turnWorkspaceForMessage } from './turn-files.js';
import { readFormulaEvidence } from '../shared/formula-review.js';
import { sumTurnUsage, usageValue, type GroupTurnUsage, type TurnUsageEntry, type TurnUsageReport } from '../shared/turn-usage.js';
import type { TurnProviderReceipt } from '../shared/turn-provider-receipt.js';
import type { MemberHistory } from './team-plan.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS turn_usage (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    round_id TEXT NOT NULL,
    prompt_id TEXT,
    message_id TEXT,
    agent_id TEXT NOT NULL,
    model TEXT,
    phase TEXT,
    status TEXT NOT NULL,
    started INTEGER NOT NULL,
    ended INTEGER,
    duration_ms REAL,
    tokens INTEGER,
    provider_receipt TEXT,
    first_text_ms REAL,
    text_span_ms REAL,
    output_tokens INTEGER,
    input_tokens INTEGER,
    generated_tokens INTEGER,
    cached_input_tokens INTEGER,
    cost_usd REAL,
    traffic_bytes INTEGER,
    tokens_omitted INTEGER NOT NULL DEFAULT 0,
    qoder_credits REAL,
    qoder_session_credits REAL
  );
  CREATE INDEX IF NOT EXISTS turn_usage_session ON turn_usage(session_id, round_id, started);
  CREATE INDEX IF NOT EXISTS turn_usage_started ON turn_usage(started);
  CREATE INDEX IF NOT EXISTS turn_usage_agent_ended ON turn_usage(agent_id, ended);
  CREATE TABLE IF NOT EXISTS group_turn_timing (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    started INTEGER NOT NULL,
    ended INTEGER,
    status TEXT NOT NULL,
    routing_notes TEXT
  );
  CREATE INDEX IF NOT EXISTS group_turn_timing_session ON group_turn_timing(session_id);
`);

/** 交接仅带当前会话仍可见的改动路径和验证结论，不带补丁、原始命令参数或输出。 */
export function handoffEvidence(sessionId: string, sinceReply?: string) {
  // A returning member already saw changes through its last saved reply.
  const after = sinceReply && db.prepare('SELECT rowid, created_at FROM messages WHERE session_id=? AND id=?')
    .get(sessionId, sinceReply);
  const paths = db.prepare(`SELECT c.path FROM turn_file_changes c
    JOIN turn_usage u USING(session_id, round_id)
    JOIN messages m ON m.session_id=u.session_id AND m.id=u.message_id
    WHERE c.session_id=? AND c.reverted_at IS NULL AND m.rowid > ?
    GROUP BY c.path ORDER BY MAX(u.started) DESC, c.path LIMIT 20`).all(sessionId, after ? after.rowid : 0);
  const checks = db.prepare(`SELECT COALESCE(NULLIF(label, ''), kind) AS name, status FROM verifications v
    WHERE session_id=? AND (EXISTS (SELECT 1 FROM messages m WHERE m.session_id=v.session_id AND m.id=v.message_id AND m.rowid > ?)
      OR (message_id IS NULL AND created_at >= (SELECT MIN(created_at) FROM messages WHERE session_id=v.session_id) AND created_at > ?))
    ORDER BY created_at DESC LIMIT 6`).all(sessionId, after ? after.rowid : 0, after ? after.created_at : '');
  return {
    paths: paths.map(row => String(row.path)),
    checks: checks.map(row => `${row.name} (${row.status})`),
  };
}

ensureUsageColumns('turn_usage', {
  provider_receipt: 'TEXT', first_text_ms: 'REAL', text_span_ms: 'REAL', output_tokens: 'INTEGER', cost_usd: 'REAL', traffic_bytes: 'INTEGER',
  input_tokens: 'INTEGER', generated_tokens: 'INTEGER', cached_input_tokens: 'INTEGER', call_meter: 'TEXT',
  tokens_omitted: 'INTEGER NOT NULL DEFAULT 0', qoder_credits: 'REAL', qoder_session_credits: 'REAL', phase: 'TEXT',
});
ensureUsageColumns('group_turn_timing', { routing_notes: 'TEXT' });

function ensureUsageColumns(table: 'turn_usage' | 'group_turn_timing', schema: Record<string, string>) {
  const usageColumns = () => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
  const existing = usageColumns();
  const columns = Object.entries(schema);
  if (columns.every(([column]) => existing.has(column))) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = usageColumns();
    for (const [column, type] of columns) {
      if (!current.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function parseProviderReceipt(raw: string | null): TurnProviderReceipt | undefined {
  if (raw === null) return;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

export function messageSpeeds(sessionId: string) {
  const rows = db.prepare(`SELECT message_id, output_tokens, text_span_ms FROM turn_usage
    WHERE session_id=? AND message_id IS NOT NULL AND status='ok' AND output_tokens>0 AND text_span_ms>=1`)
    .all(sessionId) as unknown as { message_id: string; output_tokens: number; text_span_ms: number }[];
  return new Map(rows.map(row => [row.message_id, measuredTps('ok', row.output_tokens, row.text_span_ms)]));
}

export function messageProviderReceipts(sessionId: string) {
  const rows = db.prepare(`SELECT message_id, provider_receipt FROM turn_usage
    WHERE session_id=? AND message_id IS NOT NULL AND provider_receipt IS NOT NULL`).all(sessionId) as
      { message_id: string; provider_receipt: string }[];
  return new Map(rows.map(r => [r.message_id, parseProviderReceipt(r.provider_receipt)]));
}

type Row = TurnUsageEntry & {
  id: string; roundId: string; promptId?: string; messageId?: string; agentId: string; model?: string;
  phase?: string;
  providerReceipt?: TurnProviderReceipt;
};
type RoundTiming = { id: string; started: number; ended: number | null; status: string; routing_notes: string | null };
type UsageMessage = Pick<DbMessage, 'id' | 'role' | 'created_at' | 'author_agent_id' | 'model' | 'duration_ms' | 'tokens'> & {
  content?: string;
};

export function startGroupTurnTiming(sessionId: string, roundId: string, started: number) {
  try {
    db.prepare(`INSERT INTO group_turn_timing (id, session_id, started, status) VALUES (?, ?, ?, 'running')
      ON CONFLICT(id) DO UPDATE SET status='running', ended=NULL
      WHERE group_turn_timing.session_id=excluded.session_id AND group_turn_timing.status<>'running'`)
      .run(roundId, sessionId, started);
  } catch { /* Usage history must not interrupt a run. */ }
}

/** Never send individual prices, activity or message bodies to the planner.
 * Only this group's completed work calls count. Skip cancellations and tool-only phases. */
export function teamHistory(sessionId: string, roundId: string) {
  const history = new Map<string, MemberHistory>();
  const rows = db.prepare(`SELECT agent_id, status, cost_usd, first_text_ms FROM turn_usage
    WHERE session_id=? AND round_id<>? AND phase='work' AND status IN ('ok','error')
    ORDER BY ended DESC, rowid DESC LIMIT 240`).all(sessionId, roundId);
  const prices = new Map<string, number[]>();
  const timings = new Map<string, number[]>();
  for (const row of rows) {
    const id = String(row.agent_id);
    const record = history.get(id) ?? { successes: 0, failures: 0 };
    if (record.successes + record.failures >= 20) continue;
    if (row.status === 'ok') record.successes++;
    else record.failures++;
    history.set(id, record);
    if (row.status === 'ok' && typeof row.first_text_ms === 'number' && Number.isFinite(row.first_text_ms) && row.first_text_ms > 0) {
      const values = timings.get(id) ?? [];
      values.push(row.first_text_ms);
      timings.set(id,values);
    }
    if (row.status === 'ok' && typeof row.cost_usd === 'number' && Number.isFinite(row.cost_usd) && row.cost_usd >= 0) {
      const list = prices.get(id) ?? [];
      list.push(row.cost_usd);
      prices.set(id, list);
    }
  }
  for (const [id, values] of timings) {
    if (values.length < 3) continue;
    values.sort((a,b) => a-b);
    history.get(id)!.medianFirstTextMs = (values[Math.floor((values.length - 1)/2)] + values[Math.floor(values.length/2)]) / 2;
  }
  for (const [id, values] of prices) {
    values.sort((a,b) => a-b);
    history.get(id)!.medianUSD = (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
  }
  const grades = new Map<string, number[]>();
  for (const row of db.prepare(`SELECT payload FROM agent_messages WHERE session_id=? AND intent IN ('confirm','reject')
    ORDER BY created_at DESC, rowid DESC LIMIT 120`).all(sessionId)) {
    try {
      const result = JSON.parse(String(row.payload))?.team;
      if (result?.kind !== 'review' || !history.has(result.to) || !Number.isFinite(result.score) ||
          result.score < 0 || result.score > 100) continue;
      const scores = grades.get(result.to) ?? [];
      if (scores.length < 10) scores.push(result.score);
      grades.set(result.to, scores);
    } catch { /* Older or incomplete audit entry. */ }
  }
  for (const [id, scores] of grades) history.get(id)!.quality = scores.reduce((a,b) => a+b, 0) / scores.length;
  return history;
}

export function finishGroupTurnTiming(roundId: string, routingNotes: string[] = []) {
  try {
    db.prepare("UPDATE group_turn_timing SET ended=?, status='complete', routing_notes=? WHERE id=? AND status='running'")
      .run(Date.now(), routingNotes.length ? JSON.stringify(routingNotes.slice(0, 50)) : null, roundId);
  } catch { /* Usage history must not interrupt a run. */ }
}

export function startTurnUsage(input: {
  id: string; sessionId: string; roundId: string; promptId?: string; messageId?: string; agentId: string; model?: string; phase?: string;
}) {
  const { id, sessionId, roundId, promptId, messageId, agentId, model, phase } = input;
  try {
    db.prepare(`INSERT INTO turn_usage (id, session_id, round_id, prompt_id, message_id, agent_id, model, phase, status, started)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?) ON CONFLICT(id) DO NOTHING`)
      .run(id, sessionId, roundId, promptId ?? null, messageId ?? null, agentId, model ?? null, phase ?? null, Date.now());
  } catch { /* Usage history must not interrupt a run. */ }
}

export function latestAgentCall(agentId: string) {
  const row = db.prepare(`SELECT ended, status, provider_receipt FROM turn_usage
    WHERE agent_id=? AND ended IS NOT NULL AND status NOT IN ('skipped', 'running') AND phase IS NOT 'prompt-suggestion'
    ORDER BY ended DESC LIMIT 1`).get(agentId) as { ended: number; status: string; provider_receipt: string | null } | undefined;
  return row ? { ended: row.ended, status: row.status, failure: parseProviderReceipt(row.provider_receipt)?.failure?.kind } : null;
}

export function finishTurnUsage(id: string, status: string, usage?: TurnUsageReport, receipt?: TurnProviderReceipt,
  timing?: { firstTextMs?: number; textSpanMs?: number }) {
  try {
    const tokens = usageValue(usage?.tokens);
    db.prepare(`UPDATE turn_usage SET status=?, ended=?, duration_ms=?, tokens=?, provider_receipt=?,
      first_text_ms=?, text_span_ms=?, output_tokens=?, cost_usd=?, input_tokens=?, generated_tokens=?, cached_input_tokens=?,
      tokens_omitted=?, qoder_credits=?, qoder_session_credits=?, traffic_bytes=?, call_meter=?
      WHERE id=? AND ended IS NULL`)
      .run(status, Date.now(), usageValue(usage?.durationMs), tokens, receipt ? JSON.stringify(receipt) : null,
        usageValue(timing?.firstTextMs), usageValue(usage?.textSpanMs) ?? usageValue(timing?.textSpanMs),
        usageValue(usage?.outputTokens), usageValue(usage?.cost), usageValue(usage?.tokenBreakdown?.input),
        usageValue(usage?.tokenBreakdown?.generated), usageValue(usage?.tokenBreakdown?.cachedInput),
        status === 'ok' && tokens === null && usage?.tokensOmitted ? 1 : 0, usageValue(usage?.qoderCredits),
        usageValue(usage?.qoderSessionCredits), usageValue(usage?.trafficBytes), usage?.meter ? JSON.stringify(usage.meter) : null, id);
  } catch { /* Usage history must not interrupt a run. */ }
  return measuredTps(status, usageValue(usage?.outputTokens), usageValue(usage?.textSpanMs) ?? usageValue(timing?.textSpanMs));
}

export function reconcileTurnUsage() {
  db.exec("UPDATE turn_usage SET status='interrupted' WHERE status='running';" +
    "UPDATE group_turn_timing SET status='interrupted' WHERE status='running';");
}

function roundsFor(sessionId: string, messages: UsageMessage[], group = false) {
  const storedRows = db.prepare(`SELECT id, round_id AS roundId, prompt_id AS promptId, message_id AS messageId,
    agent_id AS agentId, model, phase, status, started, ended, duration_ms AS durationMs, tokens, provider_receipt,
    tokens_omitted, qoder_credits AS qoderCredits, qoder_session_credits AS qoderSessionCredits
    FROM turn_usage WHERE session_id=? AND phase IS NOT 'prompt-suggestion' ORDER BY started, rowid`).all(sessionId) as unknown as
    (Row & { provider_receipt: string | null; tokens_omitted: number })[];
  const records: Row[] = storedRows.map(({ provider_receipt, tokens_omitted, ...row }) => ({
    ...row, providerReceipt: parseProviderReceipt(provider_receipt), tokensOmitted: tokens_omitted === 1,
  }));
  const stored = new Set(records.map(record => record.messageId));
  let promptId: string | undefined;
  for (const message of messages) {
    if (message.role === 'user') promptId = message.id;
    if (message.role !== 'assistant' || stored.has(message.id) || !message.author_agent_id) continue;
    records.push({
      id: message.id, messageId: message.id, roundId: promptId ?? message.id, promptId, agentId: message.author_agent_id,
      model: message.model ?? undefined, status: 'history', ended: Date.parse(message.created_at),
      durationMs: message.duration_ms, tokens: message.tokens,
    });
  }
  const titles = new Map(messages.filter(message => message.role === 'user').map(message =>
    [message.id, message.content?.trim().replace(/\s+/g, ' ').slice(0, 110)]));
  const timestamps = new Map(messages.filter(message => message.role === 'user')
    .map(message => [message.id, Date.parse(message.created_at)]));
  const timings = new Map(group ? (db.prepare('SELECT id, started, ended, status, routing_notes FROM group_turn_timing WHERE session_id=?')
    .all(sessionId) as unknown as RoundTiming[]).map(row => [row.id, row]) : []);
  const grouped = new Map<string, Row[]>();
  for (const record of records) {
    const list = grouped.get(record.roundId) ?? [];
    list.push(record);
    grouped.set(record.roundId, list);
  }
  return [...grouped].map(([id, entries]) => {
    const timing = timings.get(id);
    const promptId = entries.find(row => row.promptId)?.promptId;
    const promptTime = promptId ? usageValue(timestamps.get(promptId)) : null;
    const firstCall = Math.min(...entries.map(row => row.started ?? row.ended ?? Date.now()));
    const at = timing?.started ?? (group ? promptTime : null) ?? firstCall;
    const running = timing?.status === 'running' || entries.some(row => row.status === 'running');
    const ends = entries.flatMap(row => row.ended == null ? [] : [row.ended]);
    const hasStart = group && promptTime !== null || entries.every(row => row.started != null);
    const elapsedMs = timing?.ended != null ? usageValue(timing.ended - timing.started)
      : !timing && !running && hasStart && ends.length === entries.length ? usageValue(Math.max(...ends) - at) : null;
    return {
      id, at, elapsedMs: elapsedMs ?? undefined, title: titles.get(promptId ?? ''), entries, promptId, running,
      approximate: group && !timing && elapsedMs !== null,
      history: entries.some(row => row.status === 'history'),
      routingNotes: timing?.routing_notes ? JSON.parse(timing.routing_notes) as string[] : undefined,
    };
  }).sort((a, b) => b.at - a.at);
}

function groupTurnUsage(sessionId: string): GroupTurnUsage[] {
  const messages = db.prepare(`SELECT id, role, created_at, author_agent_id, model, duration_ms, tokens
    FROM messages WHERE session_id=? ORDER BY created_at, rowid`).all(sessionId) as unknown as UsageMessage[];
  return roundsFor(sessionId, messages, true).map(round => {
    const messageIds = round.entries.flatMap(row => row.messageId ? [row.messageId] : []);
    const byAgent = new Map<string, Row[]>();
    for (const entry of round.entries) {
      const calls = byAgent.get(entry.agentId) ?? [];
      calls.push(entry);
      byAgent.set(entry.agentId, calls);
    }
    return {
      id: round.id, promptId: round.promptId, messageIds, elapsedMs: round.elapsedMs ?? null,
      running: round.running, history: round.history, approximate: round.approximate,
      calls: round.entries.map(entry => ({ ...entry, phase: entry.phase ?? (entry.messageId ? undefined : 'internal') })),
      routingNotes: round.routingNotes,
      totals: sumTurnUsage(round.entries), agents: [...byAgent].map(([agentId, calls]) => ({ agentId, ...sumTurnUsage(calls) })),
    };
  });
}

export function getTurnReviewTargets(sessionId: string) {
  const rows = db.prepare(`SELECT usage.message_id AS id, usage.round_id AS roundId
    FROM turn_usage AS usage JOIN messages ON messages.id=usage.message_id AND messages.session_id=usage.session_id
    WHERE usage.session_id=? AND messages.role='assistant' AND usage.phase IS NOT 'prompt-suggestion' AND EXISTS (
      SELECT 1 FROM turn_file_changes WHERE session_id=usage.session_id AND round_id=usage.round_id
    ) ORDER BY messages.created_at DESC, messages.rowid DESC, usage.started DESC`).all(sessionId) as { id: string; roundId: string }[];
  // A group turn can have many speakers but has just one workspace snapshot.
  const seen = new Set<string>();
  const reviewRounds = rows.filter(row => {
    if (seen.has(row.roundId)) return false;
    seen.add(row.roundId);
    return true;
  });
  return { reviewableMessageIds: [...new Set(rows.map(row => row.id))], reviewRounds };
}

export function getReviewableMessageIds(sessionId: string): string[] {
  return getTurnReviewTargets(sessionId).reviewableMessageIds;
}

export function registerTurnRecordRoutes(app: Express) {
  const base = '/api/sessions/:sessionId/turn-records';
  app.get(base + '/edits/:roundId', (req, res) => {
    const summary = turnEditSummary(req.params.sessionId, req.params.roundId);
    if (!summary.files.length) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json(summary);
  });
  app.post(base + '/edits/:roundId/revert', (req, res) => {
    const ids = req.body?.confirmation;
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string')) return res.sendStatus(400);
    try {
      revertTurnEdits(req.params.sessionId, req.params.roundId, ids);
      res.json({ ok: true });
    } catch {
      res.status(409).json({ error: '未能撤销全部改动，请重新核对文件。' });
    }
  });
  app.get(base + '/meter', (req, res) => {
    const id = req.params.sessionId;
    if (!getSession(id)) return res.sendStatus(404);
    const rows = db.prepare(`SELECT agent_id, model, provider_receipt, status, phase, tokens, tokens_omitted,
      input_tokens, generated_tokens, cached_input_tokens, cost_usd, qoder_credits, output_tokens, text_span_ms,
      call_meter FROM turn_usage WHERE session_id=? AND ended IS NOT NULL ORDER BY ended, rowid`).iterate(id);
    res.set('Cache-Control', 'no-store').json(summarizeChat(rows as unknown as Iterable<MeterRow>));
  });
  app.get(base + '/usage', (req, res) => {
    const session = getSession(req.params.sessionId);
    if (session?.kind !== 'group') return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json({ rounds: groupTurnUsage(session.id) });
  });
  app.get(base, (req, res) => {
    const sessionId = req.params.sessionId;
    const session = getSession(sessionId);
    if (!session) return res.sendStatus(404);
    const messages = db.prepare(`SELECT id, role, created_at, author_agent_id, model, duration_ms, tokens,
      CASE WHEN role='user' THEN substr(content, 1, 512) END AS content
      FROM messages WHERE session_id=? ORDER BY created_at, rowid`).all(sessionId) as unknown as UsageMessage[];
    const rounds = roundsFor(sessionId, messages, session.kind === 'group');
    const messageId = typeof req.query.messageId === 'string' ? req.query.messageId : undefined;
    const roundId = typeof req.query.roundId === 'string' ? req.query.roundId : undefined;
    const round = roundId !== undefined ? rounds.find(entry => entry.id === roundId) :
      messageId !== undefined ? rounds.find(entry => entry.entries.some(row => row.messageId === messageId)) : rounds[0];
    const files = round && turnFiles(sessionId, round.id);
    const roundMessageIds = new Set(round?.entries.map(entry => entry.messageId));
    const changedPaths = new Set(files?.changes.map(change => change.path));
    const readAssistant = db.prepare("SELECT content FROM messages WHERE id=? AND session_id=? AND role='assistant'");
    const formulaEvidence = messageId !== undefined && changedPaths.size > 0 ? messages
      .filter(message => message.role === 'assistant' && roundMessageIds.has(message.id))
      .flatMap(message => readFormulaEvidence((readAssistant.get(message.id, sessionId) as { content: string } | undefined)?.content ?? ''))
      .filter(entry => changedPaths.has(entry.path)).slice(0, 24) : [];
    res.set('Cache-Control', 'no-store').json({
      rounds: rounds.slice(0, 40).map(({ id, title, at }) => ({ id, title, at })),
      round: round && { ...round, files, formulaEvidence },
    });
  });
  app.get(base + '/files/:id', (req, res) => {
    const file = readTurnChange(req.params.sessionId, req.params.id);
    if (!file) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json(file);
  });
  app.get(base + '/review-version', async (req, res) => {
    const { sessionId } = req.params;
    const messageId = req.query.messageId;
    if (typeof messageId !== 'string' || !getSession(sessionId)) return res.sendStatus(404);
    const workspace = turnWorkspaceForMessage(sessionId, messageId);
    const anyVersion = db.prepare(`SELECT 1 FROM verifications WHERE session_id=? AND message_id=?
      AND workspace_version IS NOT NULL AND workspace_version <> 'unstable' LIMIT 1`).get(sessionId, messageId);
    const current = workspace && anyVersion ? (await captureTurnWorkspace(workspace.root))?.version ?? null : null;
    res.set('Cache-Control', 'no-store').json({ snapshot: workspace?.version ?? null, current });
  });
  app.post(base + '/files/:id/review-mark', (req, res) => {
    const { key, reviewed } = req.body ?? {};
    if (typeof key !== 'string' || !/^\d{1,7}:\d{1,7}$/.test(key) || typeof reviewed !== 'boolean') return res.sendStatus(400);
    if (!setTurnReviewMark(req.params.sessionId, req.params.id, key, reviewed)) return res.sendStatus(404);
    res.sendStatus(204);
  });
  app.get(base + '/files/:id/editor', (req, res) => {
    const { side } = req.query;
    const line = Number(req.query.line);
    if ((side !== 'before' && side !== 'after') || !Number.isSafeInteger(line) || line < 1) return res.sendStatus(400);
    const target = turnChangeEditorTarget(req.params.sessionId, req.params.id, side, line);
    if (!target) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json(target);
  });
  app.post(base + '/files/:id/revert', (req, res) => {
    const { key, confirmation } = req.body ?? {};
    if (key !== undefined && (typeof key !== 'string' || !/^\d{1,7}:\d{1,7}$/.test(key))) return res.sendStatus(400);
    const expected = key === undefined ? req.params.id : `${req.params.id}:${key}`;
    if (confirmation !== expected) return res.status(400).json({ error: '请确认要撤回的改动。' });
    try {
      revertTurnChange(req.params.sessionId, req.params.id, key);
      res.json({ ok: true });
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
    }
  });
}
