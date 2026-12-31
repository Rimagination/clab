import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE, ASSISTANT_TOPIC_PREFIX, isAssistantTopic } from '../shared/assistant-session.js';
import type { AssistantModel } from '../shared/wechat.js';
import { loadAssistantDefault } from './assistant-model.js';
import { assistantModelRows, confirmedPreferences } from './assistant-memory.js';
import { assistantClabToolsAvailable } from './assistant/availability.js';
import { currentPolicy } from './assistant/policy.js';
import { directCursor, directScope, forgetDirectMember } from './direct-member-sessions.js';
import { digest, groupTranscriptRows, memberCheckpoint } from './group-member-sessions.js';
import { assembleHistory, isFailedAssistantRow } from './history.js';
import { withoutAttachmentPaths } from './handoff-attachments.js';
import { registry } from './agents/registry.js';
import { getCachedDefaultModelForAgent } from './agents/modelCatalog.js';
import { findDef } from './agents/definitions.js';
import { createMessage, createMessages, createSession, getMessage, getSession, updateSession, type DbSession, type DbMessageInput } from './db.js';
import { dataDirPath } from './paths.js';

export function assistantWorkspace(): string {
  const checkout = path.dirname(dataDirPath);
  try {
    if (JSON.parse(readFileSync(path.join(checkout, 'package.json'), 'utf8')).name === 'clab' &&
      existsSync(path.join(checkout, 'src', 'App.tsx')) && existsSync(path.join(checkout, 'server', 'index.ts'))) return checkout;
  } catch { /* Installed profiles need a writable workspace. */ }
  const workspace = path.join(dataDirPath, 'assistant-workspace');
  mkdirSync(workspace, { recursive: true });
  return workspace;
}

export function ensureAssistantSession(): DbSession {
  const found = getSession(ASSISTANT_SESSION_ID);
  if (found) return found;
  const choice = loadAssistantDefault();
  const model = choice.model ?? getCachedDefaultModelForAgent(choice.agentId) ?? findDef(choice.agentId)?.defaultModel;
  const now = new Date().toISOString();
  return createSession({
    id: ASSISTANT_SESSION_ID, title: ASSISTANT_SESSION_TITLE, kind: 'direct', pinned: 1,
    agent_id: choice.agentId, model: model ?? '', cwd: assistantWorkspace(),
    permission_mode: registry.canEnforce(choice.agentId,'plan') || !registry.canEnforce(choice.agentId,'default') ? 'plan' : 'default',
    sdk_session_id: null, agent_ids: null, orchestration: null, reasoning_effort: null, scenario_id: null,
    system_prompt: null, created_at: now, updated_at: now,
  });
}

export function assistantName(session: Pick<DbSession,'title'|'id'>) {
  return (isAssistantTopic(session.id) ? getSession(ASSISTANT_SESSION_ID)?.title : session.title)?.trim() || ASSISTANT_SESSION_TITLE;
}

export function createAssistantTopic(title: string) {
  const root = ensureAssistantSession();
  if (root.archived_at) throw new Error('请先恢复「我的助理」。');
  const now = new Date().toISOString();
  // New threads start with fresh permissions and no provider continuation.
  return createSession({
    id: ASSISTANT_TOPIC_PREFIX + randomUUID(), title: title || '新对话', kind: 'direct',
    agent_id: root.agent_id, model: root.model, cwd: root.cwd,
    permission_mode: registry.canEnforce(root.agent_id || '', 'plan') ? 'plan' : 'default',
    sdk_session_id: null, agent_ids: null, orchestration: null, reasoning_effort: root.reasoning_effort ?? null,
    scenario_id: null, system_prompt: null, created_at: now, updated_at: now,
  }, { assistantTopic:true });
}

export function sessionAssistantModel(session: DbSession): AssistantModel {
  return { agentId: session.agent_id || 'codex', model: session.model || undefined };
}

// Inactive controllers can still hold a previous private preference in their
// native transcript. Bind the checkpoint to the current set, never store its text.
export function controllerScope(scope: ReturnType<typeof directScope>, tools: boolean) {
  if (!scope) return;
  try {
    const personal = digest(confirmedPreferences());
    return (fallback?: string | null) => digest(['controller', scope(fallback), tools, personal]);
  } catch {
    return;
  }
}

export function setAssistantSessionModel(session: DbSession, choice: AssistantModel): void {
  if (session.agent_id === choice.agentId && session.model === (choice.model ?? '')) return;
  if (session.agent_id === choice.agentId) {
    updateSession(session.id, { model: choice.model ?? '', reasoning_effort: null });
    return;
  }
  const target = choice.agentId;
  const saved = memberCheckpoint(session.id, target);
  let token: string | null = null;
  if (saved) {
    const rows = groupTranscriptRows(session.id);
    const tools = currentPolicy()?.delegate !== false && assistantClabToolsAvailable(target);
    const scope = controllerScope(directScope(session, target, registry.get(target)?.kind), tools);
    const cursor = directCursor(saved, scope, target, rows);
    if (cursor && !rows.slice(cursor.next).some(row =>
      row.role === 'assistant' && row.author_agent_id === target && isFailedAssistantRow(row))) {
      token = cursor.token;
    } else forgetDirectMember(session.id, target);
  }
  updateSession(session.id, { agent_id: choice.agentId, model: choice.model ?? '',
    sdk_session_id: token, sdk_thread_permission: token ? session.permission_mode : null,
    reasoning_effort: null, handoff_context: null });
}

type AssistantText = { role: 'user' | 'assistant'; text: string };

export function importAssistantHistory(session: DbSession, key: string, history: AssistantText[], at: number): void {
  const messages = history.map(({ role, text }, index) => ({
    id: createHash('sha256').update(`wechat-history:${key}:${index}:${role}:${text}`).digest('hex'),
    session_id: session.id, role, content: text, created_at: new Date(at - history.length + index).toISOString(),
    model: null, author_agent_id: null, tool_calls: null,
  })).filter(message => !getMessage(message.id));
  if (messages.length) createMessages(messages);
}

export function assistantHistory(sessionId: string, omitCurrent = false, query = ''): AssistantText[] {
  const rows = groupTranscriptRows(sessionId);
  if (omitCurrent) rows.pop();
  const visible = withoutAttachmentPaths(assistantModelRows(rows, getSession(sessionId)?.title ?? ''));
  return assembleHistory(visible, { query, maxRounds: 6 }).messages.map(({ role, content }) => ({ role, text: content }));
}

export function saveAssistantExchange(session: DbSession, text: string, response: string | (() => string),
  choice?: AssistantModel): { messageId: string; text: string } {
  const userId = randomUUID();
  const messageId = randomUUID();
  const now = Date.now();
  const user: DbMessageInput = { id: userId, session_id: session.id, role: 'user', content: text,
    created_at: new Date(now).toISOString(), model: null, author_agent_id: null, tool_calls: null };
  const reply = (content: string): DbMessageInput => ({ id: messageId, session_id: session.id, role: 'assistant', content,
    created_at: new Date(now + 1).toISOString(), model: choice?.model ?? null, author_agent_id: choice?.agentId ?? null, tool_calls: null });
  let answer: string;
  if (typeof response === 'string') {
    answer = response;
    createMessages([user, reply(answer)]);
  } else {
    createMessage(user);
    answer = response();
    createMessage(reply(answer));
  }
  // The provider's native thread did not receive this exchange.
  updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
  return { messageId, text: answer };
}
