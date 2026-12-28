import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE } from '../shared/assistant-session.js';
import type { AssistantModel } from '../shared/wechat.js';
import { loadAssistantDefault } from './assistant-model.js';
import { assistantModelRows } from './assistant-memory.js';
import { registry } from './agents/registry.js';
import { getCachedDefaultModelForAgent } from './agents/modelCatalog.js';
import { findDef } from './agents/definitions.js';
import { createMessage, createMessages, createSession, getMessage, getMessagesBySession, getSession, updateSession, type DbSession, type DbMessageInput } from './db.js';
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

export function sessionAssistantModel(session: DbSession): AssistantModel {
  return { agentId: session.agent_id || 'codex', model: session.model || undefined };
}

export function setAssistantSessionModel(session: DbSession, choice: AssistantModel): void {
  if (session.agent_id === choice.agentId && session.model === (choice.model ?? '')) return;
  updateSession(session.id, { agent_id: choice.agentId, model: choice.model ?? '',
    sdk_session_id: null, sdk_thread_permission: null, reasoning_effort: null, handoff_context: null });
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

export function assistantHistory(sessionId: string, omitCurrent = false): AssistantText[] {
  const rows = getMessagesBySession(sessionId);
  if (omitCurrent) rows.pop();
  return assistantModelRows(rows, getSession(sessionId)?.title ?? '').filter(message => message.content.trim()).slice(-12)
    .map(({ role, content }) => ({ role, text: content.slice(0, 2400) }));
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
