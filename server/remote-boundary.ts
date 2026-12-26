import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Request, Response } from 'express';
import type { RemoteChatDevice, RemoteWorkspaceGrant } from '../shared/remote-chat.js';
import type { DbSession } from './db.js';

export const sessionKey = /^[\w-]{1,120}$/;
export const localAddress = (address?: string) => !!address && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);

export function publicDevice(device: RemoteChatDevice): RemoteChatDevice {
  const { id, name, pairedAt, expiresAt } = device;
  return { id, name, pairedAt, expiresAt };
}

export function workspaceIdentity(grant: RemoteWorkspaceGrant, session?: DbSession | null) {
  try {
    if (!session?.cwd || session.archived_at || session.id !== grant.sessionId || !isAbsolute(session.cwd) ||
        realpathSync(session.cwd) !== grant.root || realpathSync(grant.root) !== grant.root) return;
    const stat = statSync(grant.root, { bigint: true });
    if (stat.isDirectory()) return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
  } catch { /* Deleted or moved folders no longer satisfy the workspace grant. */ }
}

// These are the only operations used by the encrypted Connect channel. It never
// receives the LAN device's development permissions or a host-selected URL.
export function bridgePath(path: string, method: string) {
  if (method === 'GET') return path === '/api/user-profile' || path === '/api/runs/active?research=1' ||
    /^\/api\/research\/[\w-]{1,120}$/.test(path);
  if (method === 'PATCH') return /^\/api\/sessions\/[\w-]{1,120}(?:\/archive)?$/.test(path);
  if (method === 'DELETE') return /^\/api\/sessions\/[\w-]{1,120}$/.test(path);
  if (method !== 'POST') return false;
  return /^\/api\/runs\/[\w-]{1,120}\/(?:pause|stop)$/.test(path) ||
    /^\/api\/sessions\/[\w-]{1,120}\/followups$/.test(path) ||
    ['/api/chat', '/api/group-chat', '/api/permission-response', '/api/remote/review'].includes(path) ||
    /^\/api\/tasks\/[\w-]{1,120}\/(?:run|runs\/[\w-]{1,120}\/accept)$/.test(path) ||
    /^\/api\/research\/[\w-]{1,120}\/(?:follow-up|(?:task|book)\/[\w-]{1,120}\/decision\/[\w-]{1,120}|assignments\/[\w-]{1,120}\/(?:accept|dismiss))$/.test(path);
}

const forwardedHeaders = new Set(['host', 'accept', 'content-type', 'content-length', 'range', 'if-none-match',
  'if-modified-since', 'last-event-id', 'origin', 'sec-fetch-site']);
export function stripRemoteHeaders(req: Request) {
  for (const header of Object.keys(req.headers)) if (!forwardedHeaders.has(header)) delete req.headers[header];
}

const sessionFields = ['id', 'title', 'kind', 'model', 'agent_id', 'agent_ids', 'orchestration', 'group_reply_owner',
  'group_memory', 'scenario_id', 'created_at', 'updated_at', 'message_count', 'pinned', 'cwd', 'project_id',
  'paused_message_id', 'permission_mode', 'reasoning_effort', 'sidebar_section'];
type Row = Record<string, unknown>;
const fields = (row: Row, keys: string[]) => Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));

// Only project JSON that the remote client needs. Never copy database rows,
// SDK resume handles, system prompts, handoff text or provider configuration.
export function projectRemoteResponse(path: string, res: Response, visible: (id: unknown) => boolean) {
  const json = res.json.bind(res);
  res.json = data => {
    if (res.statusCode >= 400 || !data) return json(data);
    if (path === '/api/sessions' && Array.isArray(data.sessions)) {
      return json({ sessions: data.sessions.filter((s: Row) => !s.archived_at && typeof s.id === 'string' && sessionKey.test(s.id))
        .map((s: Row) => fields(s, sessionFields)) });
    }
    if (path.startsWith('/api/sessions/') && data.session) {
      if (!visible(data.session.id)) { res.status(404); return json({ error: '此会话已不可用。' }); }
      return json({ session: fields(data.session, sessionFields), dangling: data.dangling,
        project: data.project ? fields(data.project, ['id', 'name']) : null,
        switches: data.switches?.map((row: Row) => fields(row, ['id', 'kind', 'fromAgentId', 'fromModel', 'toAgentId', 'toModel', 'createdAt'])),
        messages: data.messages?.map((row: Row) => ({
          ...fields(row, ['id', 'role', 'content', 'model', 'author_agent_id', 'assistant_name', 'created_at',
            'duration_ms', 'cost', 'tokens', 'images', 'kbRefs', 'tool_calls']),
          blocks: Array.isArray(row.blocks) ? row.blocks.filter(b => b && b.type !== 'raw' && b.type !== 'thinking') : undefined,
        })),
      });
    }
    if (path === '/api/agents' && Array.isArray(data.agents)) {
      const agent = (a: Row) => ({ ...fields(a, ['id', 'name', 'kind', 'capabilities', 'avatar']),
        status: a.status && fields(a.status as Row, ['availability']) });
      return json({ agents: data.agents.map(agent), hiddenAgents: data.hiddenAgents?.map(agent) });
    }
    if (path === '/api/runs/active' && Array.isArray(data.runs)) {
      return json({ runs: data.runs.filter((r: Row) => visible(r.sessionId)), researchSessionIds: data.researchSessionIds?.filter(visible) });
    }
    return json(data);
  };
}

