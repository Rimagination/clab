import type { Express, Response } from 'express';
import { validate as isUuid } from 'uuid';
import { ASSISTANT_SESSION_ID, isAssistantChat } from '../shared/assistant-session.js';
import type { ChatFollowup, FollowupPause, FollowupSnapshot, QueuedGroupOptions } from '../shared/chat-followups.js';
import { isOrdinaryGroupMode, parseOrchestrationMode } from '../shared/orchestration.js';
import { extractMentioned } from '../shared/group-addressing.js';
import { CHAT_ATTACHMENT_ONLY_PROMPT, splitChatAttachmentPaths } from '../shared/pasted-image.js';
import { registry } from './agents/registry.js';
import { rememberUserAttachments } from './attachment-access.js';
import { currentPolicy } from './assistant/policy.js';
import { addressedMember } from './assistant/routing.js';
import type { ActiveSteering } from './agents/types.js';
import { activeBlueprint, groupModelSettings, validMemberEffort, validMemberModel } from './team-blueprints.js';
import { localManagement } from './local-access.js';
import { startSseHeartbeat } from './sse-heartbeat.js';
import { deliverConversationTurn, type TurnServer } from './conversation-turn.js';
import sql, { createMessage, getLatestSessionRun, getLatestUserMessageId, getMessage, getSession, withTransaction, type DbSession } from './db.js';
import { isSessionWorkActive, runHub } from './run-hub.js';
import type { RunEvent } from '../shared/blocks.js';

interface Row extends ChatFollowup {
  scope: string;
  pause: FollowupPause | null;
  group_options: string | null;
}

function ordinaryGroup(session: DbSession) {
  const mode = parseOrchestrationMode(session.orchestration ?? 'dispatch');
  return session.kind === 'group' && !!mode && isOrdinaryGroupMode(mode);
}

function members(session: DbSession): string[] {
  return JSON.parse(session.agent_ids || '[]');
}

// Only keep per-turn overrides for members still mentioned after a queue edit.
function groupOptions(session: DbSession, message: string, options: QueuedGroupOptions = {}): QueuedGroupOptions {
  const ids = members(session);
  const named = extractMentioned(splitChatAttachmentPaths(message)?.text ?? message, ids, id => registry.get(id)?.name ?? id);
  const targets = named.map(agentId => {
    const choice = options.targets?.find(t => t.agentId === agentId);
    return { agentId, modelId: choice?.modelId, reasoningEffort: choice?.reasoningEffort };
  });
  return { targets, worktree: options.worktree };
}

// Don't silently send a pending instruction to another Agent, checkout or permission level.
function scope(session: DbSession) {
  if (session.kind === 'group') return JSON.stringify([session.cwd, session.permission_mode || 'default',
    session.orchestration, session.agent_ids, session.group_reply_owner, session.group_auto_review,
    session.model, session.reasoning_effort, groupModelSettings(session.id, members(session)), activeBlueprint(session.id)]);
  const direct = [session.agent_id, session.cwd, session.permission_mode || 'default', session.model];
  return JSON.stringify(isAssistantChat(session.id) ? [...direct, currentPolicy()] : direct);
}

function eligible(session: DbSession | undefined): session is DbSession {
  return !!session && !session.archived_at && (ordinaryGroup(session) ||
    (session.kind === 'direct' && !!session.agent_id));
}

function addressedToMember(sessionId: string, message: string) {
  return isAssistantChat(sessionId) && !!addressedMember(splitChatAttachmentPaths(message)?.text ?? message);
}

// A group has multiple runs. Keep the round's framing here and replay each member
// from the existing run buffer, without copying the token stream or starting another turn.
type GroupFrame = Record<string, unknown> | RunEvent;
class GroupStream {
  private frames: GroupFrame[] = [];
  private listeners = new Set<Response>();
  constructor(readonly controlId: string, readonly userId: string) {}
  emit(event: GroupFrame) {
    if (!event.runId || event.type === 'run_start' || event.type === 'turn_done') this.frames.push(event);
    for (const res of this.listeners) res.write('data: ' + JSON.stringify(event) + '\n\n');
  }
  attach(res: Response) {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    startSseHeartbeat(res);
    for (const [index, event] of this.frames.entries()) {
      // After a reload the user bubble may already be in SQLite while the
      // preceding member is still streaming and has no persisted row yet.
      const next = event.type === 'run_start' && this.frames.slice(index + 1).find(e => e.type === 'group_user');
      res.write('data: ' + JSON.stringify(next && 'messageId' in next ? { ...event, beforeMessageId: next.messageId } : event) + '\n\n');
      if (event.type === 'run_start' && typeof event.runId === 'string') {
        for (const block of runHub.replay(event.runId, Number(event.seq)) ?? []) {
          res.write('data: ' + JSON.stringify(block) + '\n\n');
        }
      }
    }
    this.listeners.add(res);
    res.once('close', () => this.listeners.delete(res));
  }
  close() {
    for (const res of this.listeners) res.end();
    this.listeners.clear();
  }
}

export function registerChatFollowups(app: Express, server: () => TurnServer) {
  sql.exec("UPDATE chat_followups SET state = 'restart' WHERE state = 'ready'");
  const dispatching = new Map<string, string>();
  const groups = new Map<string, GroupStream>();
  const direct = new Map<string, { runId: string; userId: string; steering: ActiveSteering; accepted: string[]; controllerScope?: string }>();
  const steering = new Map<string, { id: string; done: Promise<void> }>();
  const list = (sessionId: string) => sql.prepare(`SELECT id, message, version, scope, group_options, NULLIF(state, 'ready') AS pause
    FROM chat_followups WHERE session_id = ? AND state <> 'sent' ORDER BY rowid`).all(sessionId) as unknown as Row[];
  const pause = (sessionId: string, why: FollowupPause) =>
    sql.prepare("UPDATE chat_followups SET state = ? WHERE session_id = ? AND state = 'ready'").run(why, sessionId);
  const resume = (session: DbSession) =>
    sql.prepare("UPDATE chat_followups SET state = 'ready', scope = ? WHERE session_id = ? AND state <> 'sent'")
      .run(scope(session), session.id);
  function snapshot(sessionId: string): FollowupSnapshot {
    const rows = list(sessionId);
    const sent = sql.prepare("SELECT id FROM chat_followups WHERE session_id = ? AND state = 'sent'").get(sessionId);
    const lastSent = sent && String(sent.id);
    const group = groups.get(sessionId);
    const live = direct.get(sessionId);
    // An individual member's run ID cannot reconnect or stop the full group round.
    const running = group ? { runId: group.controlId }
      : live || ((rows.length || dispatching.has(sessionId)) && getSession(sessionId)?.kind === 'direct')
        ? runHub.activeRuns().find(run => run.sessionId === sessionId && (!live || run.runId === live.runId)) : undefined;
    const userId = group?.userId ?? live?.userId ?? dispatching.get(sessionId) ?? (running && rows.length ? getLatestUserMessageId(sessionId) : undefined);
    const user = userId && running ? getMessage(userId) : undefined;
    return {
      steerRunId: live?.steering.submit ? live.runId : undefined,
      items: rows.map(({ id, message, version, group_options }) => ({ id, message, version,
        directed: (group_options && JSON.parse(group_options).targets?.length) || addressedToMember(sessionId, message) ? true : undefined })),
      paused: rows[0]?.pause ?? undefined,
      dispatching: dispatching.get(sessionId),
      lastSent,
      active: running && user ? { runId: running.runId, userId: user.id, message: user.content,
        ...(!group && { startedAt: 'startedAt' in running ? running.startedAt : undefined,
          messageId: runHub.progress(running.runId)?.messageId }) } : undefined,
    };
  }

  async function drain(sessionId: string) {
    if (dispatching.has(sessionId) || steering.has(sessionId) || isSessionWorkActive(sessionId)) return;
    const head = list(sessionId)[0];
    if (!head || head.pause) return;
    const session = getSession(sessionId);
    if (!eligible(session) || scope(session) !== head.scope || session.paused_message_id) {
      pause(sessionId, 'changed');
      return;
    }
    dispatching.set(sessionId, head.id);
    try {
      const outcome = await deliverConversationTurn(server(), session, head.message,
        { clientMessageId: head.id, queued: true, groupOptions: head.group_options ? JSON.parse(head.group_options) : undefined });
      if (outcome.error || !getMessage(head.id) || !outcome.messageId || !getMessage(outcome.messageId)) {
        pause(sessionId, 'failed');
        return;
      }
    } catch (error) {
      pause(sessionId, 'failed');
      console.warn('[ChatQueue] 无法投递后续消息', error);
      return;
    } finally {
      dispatching.delete(sessionId);
    }
    setImmediate(() => void drain(sessionId));
  }

  const base = '/api/sessions/:sessionId/followups';
  async function steer(sessionId: string, id: unknown, version: unknown, group: boolean,
    apply: (message: string, scope: string) => string | undefined | Promise<string | undefined>) {
    const item = list(sessionId).find(row => row.id === id);
    const session = getSession(sessionId);
    if (!eligible(session) || !item || item.version !== version || steering.has(sessionId) ||
        dispatching.get(sessionId) === item.id || !!item.group_options !== group || item.scope !== scope(session)) {
      return '队列或会话设置已变更，请重新核对。';
    }
    if (item.group_options && JSON.parse(item.group_options).targets?.length) return '点名的消息只能排队发送。';
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    steering.set(sessionId, { id: item.id, done });
    try {
      // The Agent can open the file as soon as the instruction arrives.
      rememberUserAttachments(sessionId, item.message);
      const error = await apply(item.message, item.scope);
      // A definitive non-delivery leaves the row and its FIFO position intact.
      if (error === 'queued') return error;
      if (error) {
        // A stale round or uncertain acknowledgement must not turn into a new automatic request.
        pause(sessionId, 'manual');
        return error;
      }
      if (group) sql.prepare('DELETE FROM chat_followups WHERE id = ?').run(item.id);
    } catch {
      pause(sessionId, 'manual');
      return '未能确认引导已送达，待发送消息已保留。';
    } finally {
      steering.delete(sessionId);
      release();
    }
  }
  app.post(base + '/steer', localManagement, async (req, res) => {
    const { sessionId } = req.params;
    const { id, version, runId } = req.body ?? {};
    const live = direct.get(sessionId);
    const submit = live?.steering.submit;
    const error = await steer(sessionId, id, version, false, async (message, itemScope) => {
      // A new address must go through routing and authorization on its own turn.
      if (addressedToMember(sessionId, message)) return 'queued';
      if (live?.controllerScope && live.controllerScope !== itemScope) return 'queued';
      if (!live || !submit || live.runId !== runId || await submit(message) === 'unavailable') return 'queued';
      withTransaction(() => {
        createMessage({ id, session_id: sessionId, role: 'user', content: message, created_at: new Date().toISOString(),
          model: null, author_agent_id: null, tool_calls: null, steered_run_id: live.runId });
        sql.prepare('DELETE FROM chat_followups WHERE id = ?').run(id);
      });
      live.accepted.push(message);
      return undefined;
    });
    if (error === 'queued') return res.status(202).json({ queued: true });
    if (error) return res.status(409).json({ error });
    res.json({ ok: true });
  });
  app.get(base + '/:controlId/stream', localManagement, (req, res) => {
    const group = groups.get(req.params.sessionId);
    if (!group || group.controlId !== req.params.controlId) return res.sendStatus(410);
    group.attach(res);
  });
  app.get(base, (req, res) => {
    res.set('Cache-Control', 'no-store').json(snapshot(req.params.sessionId));
  });
  app.post(base, (req, res) => {
    const { sessionId } = req.params;
    // Queued messages are delivered by the local host. Never turn remote
    // input into a desktop personalization command.
    if (isAssistantChat(sessionId) && res.locals.device) return res.sendStatus(403);
    const session = getSession(sessionId);
    if (!eligible(session)) return res.status(409).json({ error: '该会话暂时无法使用待发送队列' });
    const { action, id, message, version } = req.body ?? {};
    const rows = list(sessionId);
    const active = dispatching.get(sessionId);
    const busy = isSessionWorkActive(sessionId) || !!active;
    if (action === 'resume') {
      if (session.paused_message_id) return res.status(409).json({ error: '请先完成当前任务' });
      resume(session);
      void drain(sessionId);
    } else if (action === 'pause') {
      pause(sessionId, 'manual');
    } else {
      if (typeof id !== 'string' || !isUuid(id)) return res.sendStatus(400);
      if (action !== 'remove' && (typeof message !== 'string' || !message.trim())) return res.sendStatus(400);
      if (action === 'add') {
        const existing = sql.prepare('SELECT session_id FROM chat_followups WHERE id = ?').get(id) ?? getMessage(id);
        if (existing) return existing.session_id === sessionId ? res.json(snapshot(sessionId)) : res.sendStatus(409);
        if (rows.length >= 32) return res.status(409).json({ error: '待发送消息已满，请先处理已有消息' });
        let options: QueuedGroupOptions | undefined;
        if (session.kind === 'group') {
          const { targets = [], worktree } = req.body;
          const ids = members(session);
          if ((worktree !== undefined && typeof worktree !== 'boolean') || !Array.isArray(targets) || targets.length > ids.length ||
              targets.some(t => !t || !validMemberModel(ids, t.agentId, t.modelId ?? '') || !validMemberEffort(t.reasoningEffort ?? ''))) {
            return res.status(400).json({ error: '请核对本轮点名的成员、模型和推理强度。' });
          }
          options = groupOptions(session, message, { targets, worktree });
          if (targets.some(t => !options?.targets?.some(member => member.agentId === t.agentId))) {
            return res.status(409).json({ error: '点名成员已变化，请核对后再发送。' });
          }
        }
        const stopped = !busy && getLatestSessionRun(sessionId)?.status !== 'finished';
        if (req.body.legacy === true) pause(sessionId, 'manual');
        const reason = rows[0]?.pause ?? (req.body.legacy === true ? 'manual' : stopped || session.paused_message_id ? 'stopped' : null);
        sql.prepare('INSERT INTO chat_followups(id,session_id,message,scope,state,group_options) VALUES (?,?,?,?,?,?)')
          .run(id, sessionId, message, scope(session), reason ?? 'ready', options ? JSON.stringify(options) : null);
        if (!busy && !reason) void drain(sessionId);
      } else {
        const item = rows.find(row => row.id === id);
        if (!item || item.version !== version || id === active || steering.get(sessionId)?.id === id) {
          return res.status(409).json({ error: '待发送消息已更新，请重新查看' });
        }
        if (action === 'remove') sql.prepare('DELETE FROM chat_followups WHERE id = ?').run(id);
        else if (action === 'edit') {
          const options = item.group_options && JSON.stringify(groupOptions(session, message, JSON.parse(item.group_options)));
          sql.prepare('UPDATE chat_followups SET message = ?, group_options = ?, version = version + 1 WHERE id = ?').run(message, options, id);
        }
        else return res.sendStatus(400);
      }
    }
    res.json(snapshot(sessionId));
  });
  return {
    openDirect(session: DbSession, runId: string, userId: string) {
      const live = { runId, userId, steering: {} as ActiveSteering, accepted: [] as string[],
        controllerScope: isAssistantChat(session.id) ? scope(session) : undefined };
      direct.set(session.id, live);
      return live;
    },
    controllerTurn(runId: string, controller: string = ASSISTANT_SESSION_ID) {
      const live = direct.get(controller);
      return live?.runId === runId ? live : undefined;
    },
    async closeDirect(sessionId: string, runId: string) {
      if (direct.get(sessionId)?.runId !== runId) return;
      direct.delete(sessionId);
      await steering.get(sessionId)?.done;
    },
    openGroup(sessionId: string, controlId: string, userId: string) {
      const stream = new GroupStream(controlId, userId);
      groups.set(sessionId, stream);
      return stream;
    },
    steer(sessionId: string, id: unknown, version: unknown, apply: (text: string, paths?: string[]) => string | undefined | Promise<string | undefined>) {
      return steer(sessionId, id, version, true, message => {
        const files = splitChatAttachmentPaths(message);
        return files ? apply(files.text.trim() || CHAT_ATTACHMENT_ONLY_PROMPT, files.paths) : apply(message);
      });
    },
    hasPending: (sessionId: string) => list(sessionId).length > 0,
    admit(sessionId: string, queueId: unknown, message: string, group = false) {
      const reserved = dispatching.get(sessionId);
      if (reserved && queueId !== reserved) return false;
      if (queueId === undefined) return true;
      const row = list(sessionId).find(entry => entry.id === queueId);
      const session = getSession(sessionId);
      return !!row && row.message === message && eligible(session) && (session.kind === 'group') === group &&
        (!group || !!reserved) && (!reserved || (!row.pause && scope(session) === row.scope))
        && !isSessionWorkActive(sessionId, true) && !getMessage(row.id);
    },
    // Called inside the user-message transaction. Retain just the last receipt so a
    // client that missed the entire stream can invalidate its cached conversation.
    consume(session: DbSession, id: string, message: string, continueQueue: boolean) {
      sql.prepare("DELETE FROM chat_followups WHERE session_id = ? AND state = 'sent'").run(session.id);
      const result = sql.prepare(`UPDATE chat_followups SET state = 'sent', message = '', scope = '', group_options = NULL
        WHERE session_id = ? AND id = ? AND message = ? AND state <> 'sent'`).run(session.id, id, message);
      if (result.changes !== 1) throw new Error('待发送消息已变更');
      if (continueQueue) resume(session);
    },
    finish(sessionId: string, status: 'ok' | 'aborted' | 'error') {
      groups.get(sessionId)?.close();
      groups.delete(sessionId);
      if (status !== 'ok') pause(sessionId, status === 'aborted' ? 'stopped' : 'failed');
      else if (!dispatching.has(sessionId) && list(sessionId).length) setImmediate(() => void drain(sessionId));
    },
  };
}
