import type { Express } from 'express';
import { validate as isUuid } from 'uuid';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.js';
import type { ChatFollowup, FollowupPause, FollowupSnapshot } from '../shared/chat-followups.js';
import { deliverConversationTurn, type TurnServer } from './conversation-turn.js';
import sql, { getLatestSessionRun, getLatestUserMessageId, getMessage, getSession, type DbSession } from './db.js';
import { isSessionWorkActive, runHub } from './run-hub.js';

interface Row extends ChatFollowup {
  scope: string;
  pause: FollowupPause | null;
}

// Don't silently send a pending instruction to another Agent, checkout or permission level.
function scope(session: DbSession) {
  return JSON.stringify([session.agent_id, session.cwd, session.permission_mode || 'default', session.model]);
}

function eligible(session: DbSession | undefined): session is DbSession {
  return !!session && session.id !== ASSISTANT_SESSION_ID && session.kind === 'direct' &&
    !!session.agent_id && !session.archived_at;
}

export function registerChatFollowups(app: Express, server: () => TurnServer) {
  sql.exec("UPDATE chat_followups SET state = 'restart' WHERE state = 'ready'");
  const dispatching = new Map<string, string>();
  const list = (sessionId: string) => sql.prepare(`SELECT id, message, version, scope, NULLIF(state, 'ready') AS pause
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
    const running = runHub.activeRuns().find(run => run.sessionId === sessionId);
    const userId = dispatching.get(sessionId) ?? (running && rows.length ? getLatestUserMessageId(sessionId) : undefined);
    const user = userId && running ? getMessage(userId) : undefined;
    return {
      items: rows.map(({ id, message, version }) => ({ id, message, version })),
      paused: rows[0]?.pause ?? undefined,
      dispatching: dispatching.get(sessionId),
      lastSent,
      active: running && user ? { runId: running.runId, userId: user.id, message: user.content } : undefined,
    };
  }

  async function drain(sessionId: string) {
    if (dispatching.has(sessionId) || isSessionWorkActive(sessionId)) return;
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
        { clientMessageId: head.id, queued: true });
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
  app.get(base, (req, res) => {
    res.set('Cache-Control', 'no-store').json(snapshot(req.params.sessionId));
  });
  app.post(base, (req, res) => {
    const { sessionId } = req.params;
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
        const stopped = !busy && getLatestSessionRun(sessionId)?.status !== 'finished';
        if (req.body.legacy === true) pause(sessionId, 'manual');
        const reason = rows[0]?.pause ?? (req.body.legacy === true ? 'manual' : stopped || session.paused_message_id ? 'stopped' : null);
        sql.prepare('INSERT INTO chat_followups(id,session_id,message,scope,state) VALUES (?,?,?,?,?)')
          .run(id, sessionId, message, scope(session), reason ?? 'ready');
        if (!busy && !reason) void drain(sessionId);
      } else {
        const item = rows.find(row => row.id === id);
        if (!item || item.version !== version || id === active) {
          return res.status(409).json({ error: '待发送消息已更新，请重新查看' });
        }
        if (action === 'remove') sql.prepare('DELETE FROM chat_followups WHERE id = ?').run(id);
        else if (action === 'edit') sql.prepare('UPDATE chat_followups SET message = ?, version = version + 1 WHERE id = ?').run(message, id);
        else return res.sendStatus(400);
      }
    }
    res.json(snapshot(sessionId));
  });
  return {
    hasPending: (sessionId: string) => list(sessionId).length > 0,
    admit(sessionId: string, queueId: unknown, message: string) {
      const reserved = dispatching.get(sessionId);
      if (reserved && queueId !== reserved) return false;
      if (queueId === undefined) return true;
      const row = list(sessionId).find(entry => entry.id === queueId);
      const session = getSession(sessionId);
      return !!row && row.message === message && eligible(session) && (!reserved || (!row.pause && scope(session) === row.scope))
        && !isSessionWorkActive(sessionId, true) && !getMessage(row.id);
    },
    // Called inside the user-message transaction. Retain just the last receipt so a
    // client that missed the entire stream can invalidate its cached conversation.
    consume(session: DbSession, id: string, message: string, continueQueue: boolean) {
      sql.prepare("DELETE FROM chat_followups WHERE session_id = ? AND state = 'sent'").run(session.id);
      const result = sql.prepare(`UPDATE chat_followups SET state = 'sent', message = '', scope = ''
        WHERE session_id = ? AND id = ? AND message = ? AND state <> 'sent'`).run(session.id, id, message);
      if (result.changes !== 1) throw new Error('待发送消息已变更');
      if (continueQueue) resume(session);
    },
    finish(sessionId: string, status: 'ok' | 'aborted' | 'error') {
      if (status !== 'ok') pause(sessionId, status === 'aborted' ? 'stopped' : 'failed');
      else if (!dispatching.has(sessionId) && list(sessionId).length) setImmediate(() => void drain(sessionId));
    },
  };
}
