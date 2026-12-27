/**
 * S1：多智能体协议账本的查询与回放接口。
 *
 *   GET /api/agent-messages?sessionId=...&limit=   按时间升序列出信封
 *   GET /api/agent-messages/replay?sessionId=...   回放视图：时间线 + 统计 + 完整性检查
 *   GET /api/agent-messages/timeline?sessionId=... 群聊侧栏的可见通信摘要
 *
 * 「回放」在 S1 是**只读重建**：按账本还原每一封派活/汇报/交接的因果链，
 * 不重新执行 agent（重新执行属于后续阶段，且必须显式确认）。
 */

import { chatFileLink, chatLocalFile } from '../../shared/chat-media.js';
import type { Express } from 'express';
import * as db from '../db.js';
import { AGENT_MESSAGE_TEXT_LIMIT, type AgentMessage, type CommunicationEvent, type CommunicationTimeline } from '../../shared/agent-messages.js';
import { isInternalPhase, type TurnPhase } from '../orchestrator.js';
import { isGroupReviewPhase } from '../../shared/orchestration.js';
import type { TeamEvent } from '../team-plan.js';

function preview(text: unknown) {
  if (typeof text === 'string') return text.length > 800 ? text.slice(0, 800) + '…' : text;
}

/** Never surface prompts or raw model control messages. Resolve replies against visible chat history. */
function communicationTimeline(sessionId: string, revision: string): CommunicationTimeline {
  const limit = 500;
  const recent = db.recentAgentMessages(sessionId, limit + 1);
  const events: CommunicationEvent[] = [];
  const requests = new Map<string, CommunicationEvent>();
  const read = db.default.prepare('SELECT role, author_agent_id, substr(content, 1, 801) AS content, substr(content,-4096) AS tail, model, tokens, duration_ms FROM messages WHERE session_id = ? AND id = ?');
  type Message = Pick<db.DbMessage, 'role' | 'author_agent_id' | 'content' | 'model' | 'tokens' | 'duration_ms'> & { tail?: string };
  const messages = new Map<string, Message | undefined>();
  function message(id: unknown) {
    if (typeof id !== 'string') return;
    if (!messages.has(id)) messages.set(id, read.get(sessionId, id) as Message | undefined);
    return messages.get(id);
  }
  // Older envelopes lack message IDs. Only retain text still present in this group.
  let legacy: Set<string> | undefined;
  function legacyText(author: string, text: unknown) {
    if (typeof text !== 'string' || !text) return;
    if (!legacy) {
      const rows = db.default.prepare(`SELECT author_agent_id, role, substr(content, 1, ?) AS content FROM messages
        WHERE session_id = ? ORDER BY rowid DESC LIMIT ?`).all(AGENT_MESSAGE_TEXT_LIMIT, sessionId, limit * 2);
      legacy = new Set(rows.map(row => [row.role === 'user' ? 'user' : row.author_agent_id,
        String(row.content).slice(0, AGENT_MESSAGE_TEXT_LIMIT)].join('\n')));
    }
    return legacy.has(author + '\n' + text.slice(0, AGENT_MESSAGE_TEXT_LIMIT)) ? text : undefined;
  }
  for (const m of recent.slice(-limit)) {
    const p = m.payload;
    const phase = typeof p?.phase === 'string' ? p.phase : '';
    if (!p || phase === 'blind-review' || isInternalPhase(phase as TurnPhase)) continue;
    const origin = message(p.userMessageId);
    if (p.userMessageId && origin?.role !== 'user') continue;
    const from = m.sender.kind === 'system' ? 'group' : m.sender.id;
    const target = Array.isArray(m.recipients) ? m.recipients[0] : 'group';
    const to = target === 'orchestrator' ? 'group' : target;
    if (!from || !to || !Number.isFinite(Date.parse(m.createdAt))) continue;
    const base = { id: m.id, at: m.createdAt, from, to,
      originId: origin && typeof p.userMessageId === 'string' ? p.userMessageId : undefined };
    const team = p.team as TeamEvent | undefined;
    if (team) {
      const kind = team.kind === 'review' ? (team.accepted ? 'confirm' : 'reject') : team.kind;
      if (!['question','answer','transfer','delivery','confirm','reject'].includes(kind)) continue;
      const event: CommunicationEvent = { ...base, kind, text: preview(team.text), score: team.score };
      if (kind === 'question') {
        requests.set(m.id, event);
        event.state = 'waiting';
      }
      const question = m.correlationId && requests.get(m.correlationId);
      if (kind === 'answer' && question && question.kind === 'question' && question.from === to && question.to === from) {
        question.state = 'answered';
        question.relatedId = event.id;
        event.relatedId = question.id;
        question.durationMs = Math.max(0, Date.parse(event.at) - Date.parse(question.at));
      }
      events.push(event);
    } else if (m.sender.kind === 'user') {
      const text = origin?.content ?? legacyText('user', p.text);
      if (text !== undefined) events.push({ ...base, kind: 'start', text: preview(text) });
    } else if (to !== 'group' && phase && m.intent !== 'escalate') {
      const kind = m.intent === 'handoff' ? 'handoff' : isGroupReviewPhase(phase) || m.intent === 'critique' ? 'review'
        : ['summary', 'converge', 'research-report'].includes(phase) ? 'summary' : 'dispatch';
      const task = typeof p.taskLabel === 'string' ? p.taskLabel : origin?.content;
      const event: CommunicationEvent = { ...base, kind, text: preview(task), state: 'sent' };
      requests.set(m.id, event);
      events.push(event);
    } else if (m.sender.kind === 'agent' && to === 'group') {
      if (typeof p.text === 'string' && p.text.trimStart().startsWith('CLAB_TEAM ')) continue;
      const reply = message(p.messageId);
      if (p.messageId && (reply?.role !== 'assistant' || reply.author_agent_id !== from)) continue;
      const text = reply?.content ?? legacyText(from, p.text);
      const model = typeof p.reportedModel === 'string' ? p.reportedModel : reply?.model || undefined;
      const request = m.correlationId && requests.get(m.correlationId);
      const kind = m.intent === 'abstain' ? 'stopped' : m.intent === 'escalate' ? 'failed' : 'report';
      const referenced = m.refs?.artifacts?.flatMap(ref => ref.kind === 'file' && typeof ref.label === 'string'
        ? [ref.label.split(/[\\/]/).pop()!.slice(0, 160)] : []) ?? [];
      // A linked result can appear in the visible reply even if the adapter
      // didn't populate artifact refs. Keep just its display filename.
      const linked = (reply?.tail ?? '').split('\n').flatMap(line => {
        const file = chatFileLink(line, chatLocalFile)?.file;
        return file ? [file.split('/').pop()!.slice(0,160)] : [];
      });
      const files = [...new Set([...referenced, ...linked])].filter(Boolean).slice(0, 12);
      const result: CommunicationEvent = { ...base, kind, fromModel: model, text: preview(text),
        resultId: reply && typeof p.messageId === 'string' ? p.messageId : undefined,
        durationMs: reply?.duration_ms ?? undefined, tokens: reply?.tokens ?? undefined, files };
      if (request && request.to === from && request.kind !== 'question') {
        request.toModel = model;
        request.state = kind === 'report' ? 'finished' : kind;
        request.relatedId = m.id;
        request.resultId = result.resultId;
        request.durationMs = result.durationMs ?? Math.max(0, Date.parse(m.createdAt) - Date.parse(request.at));
        request.tokens = result.tokens;
        request.files = files;
        result.relatedId = request.id;
      }
      events.push(result);
    } else if (m.intent === 'done' || m.intent === 'escalate') {
      const kind = p.aborted ? 'stopped' : p.pendingHuman ? 'pending' : m.intent === 'done' ? 'done' : 'failed';
      events.push({ ...base, kind, text: preview(p.reason) });
    }
  }
  return { revision, events, truncated: recent.length > limit };
}

function summarize(messages: AgentMessage[]): {
  byIntent: Record<string, number>;
  bySender: Record<string, number>;
  first: string | null;
  last: string | null;
} {
  const byIntent: Record<string, number> = {};
  const bySender: Record<string, number> = {};
  for (const m of messages) {
    byIntent[m.intent] = (byIntent[m.intent] ?? 0) + 1;
    bySender[m.sender.id] = (bySender[m.sender.id] ?? 0) + 1;
  }
  return {
    byIntent,
    bySender,
    first: messages[0]?.createdAt ?? null,
    last: messages[messages.length - 1]?.createdAt ?? null,
  };
}

export function registerAgentMessageRoutes(app: Express): void {
  app.get('/api/agent-messages/timeline', (req, res) => {
    const id = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    if (!id || db.getSession(id)?.kind !== 'group') return res.sendStatus(404);
    // During a long-running turn, unchanged polls only need the two indexed tails.
    const last = db.default.prepare(`SELECT
      (SELECT id FROM agent_messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1) AS event,
      (SELECT id FROM messages WHERE session_id = ? ORDER BY rowid DESC LIMIT 1) AS message
    `).get(id, id)!;
    const revision = JSON.stringify([last.event, last.message]);
    res.set('Cache-Control', 'no-store');
    if (req.query.revision === revision) return res.status(204).end();
    res.json(communicationTimeline(id, revision));
  });

  app.get('/api/agent-messages', (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
      const messages = db.listAgentMessages(sessionId, limit);
      res.json({ messages });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/agent-messages/replay', (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      const messages = db.listAgentMessages(sessionId, 2000);
      const ids = new Set(messages.map(m => m.id));
      const danglingCorrelation = messages
        .filter(m => m.correlationId && !ids.has(m.correlationId))
        .map(m => ({ id: m.id, correlationId: m.correlationId, intent: m.intent }));
      res.json({
        sessionId,
        stats: summarize(messages),
        integrity: {
          danglingCorrelation,
          hasUserDispatch: messages.some(m => m.sender.kind === 'user' && m.intent === 'dispatch'),
          hasDone: messages.some(m => m.intent === 'done' || m.intent === 'escalate'),
        },
        timeline: messages.map(m => ({
          id: m.id,
          at: m.createdAt,
          intent: m.intent,
          from: `${m.sender.kind}:${m.sender.id}`,
          to: m.recipients,
          correlationId: m.correlationId,
          summary: String(
            (m.payload as Record<string, unknown>)?.text ??
              (m.payload as Record<string, unknown>)?.prompt ??
              (m.payload as Record<string, unknown>)?.status ??
              ''
          ).slice(0, 160),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
