import { measuredTps } from '../shared/output-speed.js';
import { RECENT_MINUTES, type MonitorTask } from '../shared/desktop-monitor.js';
import { listPendingPermissionMeta } from './agents/permissionMeta.js';
import { registry } from './agents/registry.js';
import db, { getSession } from './db.js';
import { activeResearchSessionIds, listResearchAttention } from './research-queue.js';
import { nativeActivity } from './library/native-activity.js';
import { runHub } from './run-hub.js';
import { assistantTaskIds } from './assistant/session-links.js';

// Bound the frequent lookup by finish time, even for a profile with a long history.
db.exec('CREATE INDEX IF NOT EXISTS idx_runs_finished_at ON runs(finished_at)');
const recentSql = `
  SELECT r.session_id, r.agent_id, r.status, r.started_at, r.finished_at, u.output_tokens, u.text_span_ms
  FROM runs r LEFT JOIN turn_usage u ON u.id=r.id AND u.status='ok' LEFT JOIN reviewed_runs seen ON seen.id = r.id
  WHERE r.finished_at >= ? AND (r.status = 'finished' OR
    (r.status IN ('failed', 'interrupted') AND seen.id IS NULL))
    AND r.id = (SELECT id FROM runs WHERE session_id = r.session_id ORDER BY started_at DESC, rowid DESC LIMIT 1)
  ORDER BY r.finished_at DESC
`;

type Recent = {
  output_tokens: number | null;
  text_span_ms: number | null;
  session_id: string;
  agent_id: string | null;
  status: 'finished' | 'failed' | 'interrupted';
  started_at: string;
  finished_at: string;
};

// One entry per conversation. A request for a decision takes priority over
// running siblings in a group. Never project permission inputs or messages.
export function desktopMonitorTasks(now = Date.now()): MonitorTask[] {
  const tasks = new Map<string, MonitorTask>();
  function add(id: string, status: MonitorTask['status'], since?: number, agent?: string | null, finishedAt?: number, activity?: MonitorTask['activity']) {
    if (tasks.has(id)) return;
    const session = getSession(id);
    if (!session || session.archived_at) return;
    const agentId = agent || session.agent_id || undefined;
    tasks.set(id, {
      sessionId: id, title: session.title.slice(0, 160), status,
      since: since || Date.parse(session.updated_at) || now, finishedAt, activity,
      agentId, agentName: agentId ? registry.get(agentId)?.name || agentId : undefined,
    });
  }

  for (const meta of listPendingPermissionMeta(now)) add(meta.sessionId, 'approval', meta.at, meta.agentId);
  for (const { sessionId, decision } of listResearchAttention()) {
    if (!decision.answer) add(sessionId, 'decision', Date.parse(decision.requestedAt));
  }
  const runs = runHub.activeRuns();
  const delegated = new Set(runs.length > 1 ? assistantTaskIds() : []);
  for (const run of runs) {
    if (!run.sessionId) continue;
    add(run.sessionId, 'running', run.startedAt, run.agentId, undefined, runHub.activity(run.runId));
    const item = tasks.get(run.sessionId);
    if (item && delegated.has(run.sessionId)) item.delegated = true;
    if (item && run.liveTps) item.liveTps = (item.liveTps ?? 0) + run.liveTps;
  }
  for (const id of activeResearchSessionIds()) add(id, 'running');
  const cutoff = new Date(now - RECENT_MINUTES * 60_000).toISOString();
  for (const row of db.prepare(recentSql).all(cutoff) as unknown as Recent[]) {
    if (tasks.has(row.session_id)) continue;
    add(row.session_id, row.status, Date.parse(row.started_at), row.agent_id, Date.parse(row.finished_at));
    const task = tasks.get(row.session_id);
    if (task && row.status === 'finished') task.tokensPerSecond = measuredTps('ok', row.output_tokens, row.text_span_ms);
  }
  for (const item of nativeActivity()) {
    if (item.state === 'stopped') continue;
    const sessionId = 'native-monitor:' + item.id;
    const status = item.state === 'waiting' ? 'decision' : item.state === 'tool' ? 'running' : item.state;
    tasks.set(sessionId, { sessionId, agentId: item.agent, external: true, status,
      agentName: registry.get(item.agent)?.name ?? item.agent,
      title: (registry.get(item.agent)?.name ?? item.agent) + ' ' + item.id.slice(-6),
      since: item.since, activity: item.state === 'tool' ? 'tool' : undefined,
      finishedAt: status === 'failed' || status === 'finished' ? item.at : undefined });
  }
  const rank = { approval: 0, decision: 1, failed: 2, interrupted: 2, running: 3, finished: 4 };
  return [...tasks.values()].sort((a, b) => rank[a.status] - rank[b.status]);
}
