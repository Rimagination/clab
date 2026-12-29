import { createHash, randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.js';
import { registry } from './agents/registry.js';
import { controllerScope } from './assistant-session.js';
import { assistantClabToolsAvailable } from './assistant/availability.js';
import { currentPolicy } from './assistant/policy.js';
import { childTasksOfRun } from './assistant/session-links.js';
import { directScope } from './direct-member-sessions.js';
import type { AgentEvent } from './agents/types.js';
import { ActiveWork } from './agents/active-work.js';
import { postToTurnServer, type TurnServer } from './conversation-turn.js';
import sql, { getLatestSessionRun, getSession, withTransaction, type DbSession } from './db.js';
import { loadPrefs } from './preferences.js';
import { isSessionWorkActive } from './run-hub.js';

// The transcript and resume token stay in their original tables. A checkpoint
// identifies one interrupted turn, never a command to replay.
interface Checkpoint {
  run_id: string;
  session_id: string;
  message_id: string;
  fingerprint: string;
}

function ensureTable() {
  sql.exec(`CREATE TABLE IF NOT EXISTS turn_continuations (
    run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, fingerprint TEXT NOT NULL
  )`);
}

function controllerBinding(s: DbSession) {
  if (s.id !== ASSISTANT_SESSION_ID) return;
  const id = s.agent_id;
  if (!id) return null;
  const policy = currentPolicy();
  const tools = policy?.delegate !== false && assistantClabToolsAvailable(id);
  const scope = controllerScope(directScope(s, id, registry.get(id)?.kind), tools);
  return scope ? [scope(), policy] : null;
}

function fingerprint(s: DbSession, binding = controllerBinding(s)) {
  if (binding === null) return;
  return createHash('sha256').update(JSON.stringify([
    s.agent_id, s.sdk_session_id, s.model, s.cwd, s.permission_mode, s.sdk_thread_permission,
    s.reasoning_effort, s.scenario_id, s.system_prompt, s.project_id, s.handoff_context,
    ...(binding ?? []),
  ])).digest('hex');
}

export function trackContinuation(runId: string, session: DbSession, messageId: string, signal: AbortSignal) {
  ensureTable();
  const work = new ActiveWork();
  const binding = controllerBinding(session);
  let saved = false;
  let supported = true;
  let token = session.sdk_session_id;
  const clear = () => {
    if (saved) sql.prepare('DELETE FROM turn_continuations WHERE run_id = ?').run(runId);
    saved = false;
  };
  signal.addEventListener('abort', clear, { once: true });
  return {
    accept(event: AgentEvent) {
      if (signal.aborted) return;
      if (event.type === 'init') {
        if (event.nativeResumeSupported === false) { supported = false; clear(); }
        if (event.invalidateResumeToken || (event.resumeToken && token !== event.resumeToken)) {
          clear();
          token = event.invalidateResumeToken ? null : event.resumeToken!;
        }
        return;
      }
      if (event.type === 'permission_request' || event.type === 'tool') {
        work.accept(event);
        return clear();
      }
      work.accept(event);
      if (event.type === 'done' || event.type === 'error' || work.pending) return clear();
      if (!supported || saved || !token || !(event.type === 'tool_result' ||
          (event.type === 'thinking' && (event.redacted || event.content.trim())) ||
          (event.type === 'text' && event.content.trim()))) return;
      const current = getSession(session.id);
      if (!current || current.sdk_session_id !== token || loadPrefs().resumeInterruptedRuns === false) return;
      const expected = { ...session, sdk_session_id: token,
        sdk_thread_permission: token !== session.sdk_session_id || session.agent_id === 'codex'
          ? (session.permission_mode || 'default') : session.sdk_thread_permission };
      const key = fingerprint(expected, binding);
      if (!key || fingerprint(current) !== key) return;
      sql.prepare('INSERT OR REPLACE INTO turn_continuations VALUES (?, ?, ?, ?)')
        .run(runId, session.id, messageId, key);
      saved = true;
    },
    close() {
      signal.removeEventListener('abort', clear);
      clear();
    },
  };
}

const tickets = new Map<string, Checkpoint>();

export function validContinuation(row: Checkpoint) {
  const s = getSession(row.session_id);
  if (!s || s.kind !== 'direct' || s.archived_at || !s.sdk_session_id || s.paused_message_id ||
      s.handoff_context || fingerprint(s) !== row.fingerprint || loadPrefs().resumeInterruptedRuns === false) return;
  if (s.id === ASSISTANT_SESSION_ID && childTasksOfRun(s.id, row.run_id).length) return;
  const run = getLatestSessionRun(s.id);
  if (run?.id !== row.run_id || run.status !== 'interrupted' || run.agent_id !== s.agent_id ||
      Date.now() - Date.parse(run.started_at) > 24 * 60 * 60_000) return;
  const last = sql.prepare('SELECT id, role FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(s.id) as { id: string; role: string } | undefined;
  if (last?.id === row.message_id && last.role === 'user') return s;
}

export function claimContinuation(ticket: string, sessionId: string) {
  const row = tickets.get(ticket);
  if (!row || row.session_id !== sessionId) return;
  tickets.delete(ticket);
  return validContinuation(row) ? row : undefined;
}

const continuation = 'Clab 重启时上一轮中断了。请在当前原生会话中续接。先核对先前的结果、文件和仍在运行的任务，只完成尚未完成的部分。不要重复已执行的操作。无法确认有外部影响的操作是否生效时，请停下并说明情况。';

export async function resumeInterruptedTurns(server: TurnServer) {
  ensureTable();
  // Claim once before dispatch. A second crash must not create a restart loop.
  const rows = withTransaction(() => {
    const pending = sql.prepare(`SELECT c.* FROM turn_continuations c JOIN runs r ON r.id=c.run_id
      WHERE r.status='interrupted' ORDER BY r.started_at DESC`).all() as unknown as Checkpoint[];
    sql.exec("DELETE FROM turn_continuations WHERE run_id NOT IN (SELECT id FROM runs WHERE status='running')");
    return pending;
  });
  const worker = async () => {
    for (let row = rows.shift(); row; row = rows.shift()) {
      const session = validContinuation(row);
      if (!session || isSessionWorkActive(session.id)) continue;
      const ticket = randomUUID();
      tickets.set(ticket, row);
      try {
        const response = await postToTurnServer(server, '/api/chat', {
          sessionId: session.id, requireExistingSession: true, restartTicket: ticket,
          message: continuation, regenerate: true, resumeChoice: 'continue',
        });
        if (!response.ok) console.warn('[Recovery] 续接未受理', response.status);
        // Consume without buffering a long response in memory.
        await response.body?.pipeTo(new WritableStream());
      } catch {
        console.warn('[Recovery] 未确认续接结果，保留原记录，不重复派发');
      } finally {
        tickets.delete(ticket);
      }
    }
  };
  await Promise.all([worker(), worker()]);
}
