import type { DbSession } from './db.js';
import { groupReplyOptions } from '../shared/group-addressing.js';
import type { QueuedGroupOptions } from '../shared/chat-followups.js';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.js';
import { readSseStream } from '../shared/sse-parse.js';

export interface TurnServer {
  port: number;
  host?: string;
}

/** Internal requests use the configured host and the same local token as the composer. */
export function postToTurnServer(server: TurnServer, endpoint: string, body: unknown, signal?: AbortSignal, client?: 'clab-mcp') {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (client) headers.set('x-clab-client', client);
  const token = process.env[CLAB_LOCAL_TOKEN_ENV];
  if (token) headers.set(CLAB_TOKEN_HEADER, token);
  const host = !server.host || ['0.0.0.0', '::'].includes(server.host) ? '127.0.0.1' : server.host;
  return fetch(`http://${host.includes(':') ? '[' + host + ']' : host}:${server.port}${endpoint}`, {
    method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error',
  });
}

export interface ConversationTurnTarget {
  agentId?: string;
  agentIds?: string[];
  orchestration?: string;
  model?: string;
}

export function conversationOutcome(group: boolean, onMessage?: (id: string) => void) {
  let messageId: string | undefined;
  let ended = false;
  let failure: string | undefined;
  let successful = false;
  const remember = (id: string) => { messageId = id; onMessage?.(id); };
  return {
    accept(event: Record<string, unknown>) {
      if (event.type === 'group_init' && typeof event.userMessageId === 'string') remember(event.userMessageId);
      if (group && ['turn_done', 'group_note'].includes(String(event.type)) && typeof event.messageId === 'string') remember(event.messageId);
      if (!group && event.type === 'run_start' && typeof event.messageId === 'string') remember(event.messageId);
      if (event.type === 'error' && event.scope !== 'tool' && event.scope !== 'block') failure = String(event.message);
      if (event.type === 'run_end') {
        if (!group) ended = true;
        successful ||= !group && event.status === 'ok';
        if (typeof event.status === 'string' && event.status !== 'ok') failure ??= 'Agent 执行未完成';
      }
      if (group && event.type === 'turn_done') successful ||= typeof event.messageId === 'string';
      if (group && event.type === 'done') {
        ended = true;
        if (event.researchCompleted === false) failure ??= '研究任务尚未完成，请查看会话';
        if (event.teamCompleted === false) failure ??= '群聊任务尚未完成或通过验收，请查看会话';
        successful ||= event.researchCompleted === true;
      }
    },
    result(streamError?: string) {
      const error = failure ?? streamError ?? (!ended ? '执行流提前结束'
        : !successful ? '没有 Agent 完成本轮执行' : undefined);
      return { messageId, error };
    },
  };
}

/** Deliver through the same permission, persistence and execution path as the composer. */
export async function deliverConversationTurn(
  server: TurnServer,
  session: DbSession,
  message: string,
  options: ConversationTurnTarget & {
    client?: 'clab-mcp';
    resume?: boolean;
    resumePausedMessageId?: string;
    queued?: boolean;
    groupOptions?: QueuedGroupOptions;
    clientMessageId?: string;
    scheduleWorkspaceRun?: string;
    onMessage?: (id: string) => void;
    onAccepted?: () => void;
  } = {},
) {
  const group = session.kind === 'group';
  const response = await postToTurnServer(server, group ? '/api/group-chat' : '/api/chat', {
      sessionId: session.id, requireExistingSession: true, message, backgroundTurn: !options.queued && !options.resumePausedMessageId,
      clientMessageId: options.clientMessageId, resumePausedMessageId: options.resumePausedMessageId,
      ...(options.queued && { queueItemId: options.clientMessageId }),
      ...(group ? {
        agentIds: options.agentIds ?? JSON.parse(session.agent_ids ?? '[]'),
        orchestration: options.orchestration ?? session.orchestration ?? 'dispatch',
        scheduleWorkspaceRun: options.scheduleWorkspaceRun,
        ...(options.queued && {
          controlId: options.clientMessageId,
          ...groupReplyOptions(options.groupOptions?.targets),
          worktree: options.groupOptions?.worktree,
          reviewWorktrees: true,
        }),
      } : { agentId: options.agentId ?? session.agent_id ?? undefined, model: options.model,
        ...(options.resume ? { resumeChoice: 'fresh' } : {}) }),
  }, undefined, options.client);
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: unknown; confirm?: { title?: string } } | null;
    throw new Error(typeof data?.error === 'string' ? data.error : data?.confirm?.title ?? `发送失败（HTTP ${response.status}）`);
  }
  options.onAccepted?.();
  const outcome = conversationOutcome(group, options.onMessage);
  try { await readSseStream(response, outcome.accept); }
  catch (error) { return outcome.result((error as Error).message); }
  return outcome.result();
}
