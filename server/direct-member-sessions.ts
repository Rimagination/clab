import { nativeDirectAgent } from './agents/session-capabilities.js';
import { savedLink, type CodexSync } from './agents/codex-branch.js';
import { deltaHeader, type HandoffPreview } from '../shared/session-context.js';
import { estimateTokens } from './context-tokens.js';
import { getScenario } from '../shared/scenarios.js';
import { findDef, validGeminiSessionId } from './agents/definitions.js';
import type { AgentKind, AgentProvider, SendContext } from './agents/types.js';
import sql, { getMessagesBySession, getSession, localImport, type DbSession } from './db.js';
import { digest, memberCheckpoint, memberScope, type Checkpoint } from './group-member-sessions.js';
import { agentHandoffSummary } from './handoff-attachments.js';
import { isFailedAssistantRow, HISTORY_TOKEN_BUDGET, SUMMARY_TOKEN_BUDGET, type HistorySourceRow } from './history.js';
import { agentHistoryBudget } from './model-cache.js';
import { handoffEvidence } from './turn-records.js';

export { deltaHeader };

// Only the active binding is mirrored in sessions.sdk_session_id. The other
// checkpoints are private, keyed by the same (chat, agent) as group members.

export { nativeDirectAgent };

export function validDirectToken(agent: string, token?: string | null): token is string {
  return !!token?.trim() && token.length <= 2048 && (agent !== 'gemini' || validGeminiSessionId(token));
}

export function directScope(session: Pick<DbSession,'system_prompt' | 'scenario_id'> &
    Partial<Pick<DbSession,'cwd' | 'permission_mode'>>, agent: string, kind: AgentKind | undefined,
  cwd = session.cwd || process.cwd(), permission = session.permission_mode || 'default',
  scenario = session.scenario_id || undefined) {
  if (!kind || !nativeDirectAgent(agent, kind)) return;
  try {
    return memberScope(agent, kind, {
      cwd, permissionMode: permission as SendContext['permissionMode'], allowedTools: getScenario(scenario)?.tools,
    }, ['direct', session.system_prompt, scenario]).scopeFor;
  } catch {
    // A missing workspace or unreadable account cannot establish ownership.
    return;
  }
}

export function directCursor(saved: Checkpoint | undefined, scope: ReturnType<typeof directScope>,
    agent: string, rows: HistorySourceRow[]) {
  if (!scope || !saved?.reply_id || !validDirectToken(agent, saved.token) ||
      scope(saved.fallback_id) !== saved.scope) return;
  const end = rows.findIndex(row => row.id === saved.reply_id);
  // Accepted guidance is displayed after the reply it steered. It is part
  // of the same native turn and must not be replayed as a later request.
  let next = end + 1;
  while (rows[next]?.steered_run_id) next++;
  if (end < 0 || rows[end].role !== 'assistant' || rows[end].author_agent_id !== agent ||
      isFailedAssistantRow(rows[end]) || digest(rows.slice(0, next).map(row => row.id)) !== saved.history_hash) return;
  return { token: saved.token, reply: saved.reply_id, replyIndex: end, next, fallbackId: saved.fallback_id ?? undefined };
}

export function forgetDirectMember(session: string, agent: string) {
  sql.prepare('DELETE FROM group_member_sessions WHERE session_id=? AND agent_id=?').run(session, agent);
}

// Only advance after the answer was committed. Do not infer receipt from a
// session/init event or from another agent's latest message.
export function saveDirectMember(session: DbSession, agent: string, scope: ReturnType<typeof directScope>,
    reply: string, token: string | null, fallbackId?: string, sync?: CodexSync, runId?: string) {
  if (!scope || !validDirectToken(agent, token)) return;
  const current = getSession(session.id);
  if (current?.kind !== 'direct' || current.agent_id !== agent || current.sdk_session_id !== token ||
      current.cwd !== session.cwd || current.permission_mode !== session.permission_mode ||
      current.scenario_id !== session.scenario_id || current.system_prompt !== session.system_prompt) return;
  const ids = sql.prepare(`SELECT id, role, steered_run_id FROM messages WHERE session_id=? ORDER BY created_at, rowid`).all(session.id);
  const prompt = ids.findLast(row => row.role === 'user' && !row.steered_run_id)?.id;
  const last = ids.findLast(row => !runId || row.steered_run_id !== runId);
  if (!prompt || last?.id !== reply) return;
  sql.prepare(`INSERT OR REPLACE INTO group_member_sessions
    (session_id,agent_id,scope,prompt_id,reply_id,history_hash,token,fallback_id,codex_sync) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(session.id, agent, scope(fallbackId), prompt, reply, digest(ids.map(row => row.id)), token, fallbackId ?? null,
      fallbackId ? null : savedLink(sync, token, reply));
}

export function directHandoff(session: DbSession, target: string, kind: AgentKind | undefined, cwd = session.cwd,
  provider?: AgentProvider, model?: string) {
  const rows = getMessagesBySession(session.id);
  const from = session.agent_id;
  const last = rows.at(-1);
  // Older installs have only the active binding. Adopt that one exact,
  // completed turn on first switch. Never infer a thread from library history.
  if (from && last?.role === 'assistant' && last.author_agent_id === from && !session.handoff_context &&
      !isFailedAssistantRow(last) && validDirectToken(from, session.sdk_session_id) &&
      (session.sdk_thread_permission || 'default') === (session.permission_mode || 'default') &&
      !memberCheckpoint(session.id, from) && localImport(session.id)?.imported_tail_id !== last.id) {
    saveDirectMember(session, from, directScope(session, from, findDef(from)?.descriptor.kind), last.id, session.sdk_session_id);
  }
  const saved = memberCheckpoint(session.id, target);
  const cursor = cwd === session.cwd && saved
    ? directCursor(saved, directScope(session, target, kind), target, rows) : undefined;
  if (saved && !cursor) forgetDirectMember(session.id, target);
  const missed = cursor ? rows.slice(cursor.next) : rows;
  const budget = agentHistoryBudget(target, model, kind === 'http' ? HISTORY_TOKEN_BUDGET : SUMMARY_TOKEN_BUDGET,
    '', session.system_prompt, cursor ? rows[cursor.replyIndex] : undefined, provider);
  // A switch precedes the next question. Keep its preview compact even on
  // large-window models and leave room for targeted original passages.
  const handoffPreview: HandoffPreview = {
    mode: cursor ? 'resume' : kind === 'http' ? 'http' : 'history',
    available: 0, included: 0, clipped: 0, tokens: 0,
  };
  const text = agentHandoffSummary(missed, cwd, kind !== 'http', handoffEvidence(session.id, cursor?.reply),
    cursor ? deltaHeader : '', Math.min(budget, 1600), undefined, handoffPreview);
  handoffPreview.tokens = estimateTokens(text);
  return {
    handoffPreview,
    sdk_session_id: cursor?.token ?? null,
    sdk_thread_permission: cursor ? session.permission_mode || 'default' : null,
    handoff_context: text || null,
  };
}
