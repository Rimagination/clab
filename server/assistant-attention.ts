import { randomUUID } from 'node:crypto';
import db, { createMessage, getSession, updateSession } from './db.js';
import { isSessionWorkActive } from './run-hub.js';
import { checkPersonal } from './assistant/personal.js';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE } from '../shared/assistant-session.js';
import type { ResearchAttentionItem, ResearchDecision } from '../shared/research-queue.js';

db.exec(`CREATE TABLE IF NOT EXISTS assistant_attention (
  id TEXT PRIMARY KEY, message_id TEXT NOT NULL, decision TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assistant_seen_decisions (id TEXT PRIMARY KEY);`);

const decisionTag = /<!--\s*clab-attention\s*:\s*([\s\S]*?)-->/g;
export const assistantDecisionPrompt = '如果一项长任务已做到必须由用户选择才能继续，在正文给出简短的问题和选项，末尾附上 <!-- clab-attention: {"question":"要问的问题","reason":"为什么需要用户决定","options":["选项一","选项二"]} -->。仅在确实需要这么做时添加，可由你判断和处理的工作继续完成。';

export function cleanAssistantDecisionTag(text: string): string {
  const clean = text.replace(decisionTag, '');
  return clean === text ? text : clean.trimEnd();
}

export function captureAssistantDecision(messageId: string, raw: string): void {
  const match = [...raw.matchAll(decisionTag)].at(-1);
  if (!match) return;
  let input: { question?: unknown; reason?: unknown; options?: unknown };
  try { input = JSON.parse(match[1]); } catch { return; }
  if (!input || typeof input.question !== 'string' || typeof input.reason !== 'string' ||
    !input.question.trim() || !input.reason.trim()) return;
  const options = Array.isArray(input.options) ? input.options
    .filter((value): value is string => typeof value === 'string' && !!value.trim())
    .map(value => value.trim().slice(0, 300)).slice(0, 5) : [];
  const decision: ResearchDecision = { id: messageId, question: input.question.trim().slice(0, 240),
    reason: input.reason.trim().slice(0, 800), options, through: 0, requestedAt: new Date().toISOString() };
  db.prepare('INSERT OR IGNORE INTO assistant_attention (id,message_id,decision) VALUES (?,?,?)')
    .run(decision.id, messageId, JSON.stringify(decision));
}

export function listAssistantAttention(): ResearchAttentionItem[] {
  return (db.prepare(`SELECT a.message_id AS messageId, a.decision, s.id AS sessionId, s.title AS sessionTitle
    FROM assistant_attention a JOIN messages m ON m.id = a.message_id
    JOIN sessions s ON s.id=m.session_id WHERE s.archived_at IS NULL`).all() as
    { messageId: string; decision: string; sessionId: string; sessionTitle: string }[])
    .map(({ messageId, decision, sessionId, sessionTitle }) => ({
    source: 'assistant', sessionId, sessionTitle: sessionTitle || ASSISTANT_SESSION_TITLE,
    taskId: messageId, messageId, decision: JSON.parse(decision) as ResearchDecision,
  }));
}

export function recordAssistantAnswer(id: string, text: string): ResearchDecision | undefined {
  const row = db.prepare('SELECT decision FROM assistant_attention WHERE id=?').get(id) as { decision: string } | undefined;
  if (!row) return;
  const decision = JSON.parse(row.decision) as ResearchDecision;
  if (decision.answer) return;
  decision.answer = { text, at: new Date().toISOString() };
  db.prepare('UPDATE assistant_attention SET decision=? WHERE id=?').run(JSON.stringify(decision), id);
  return decision;
}

export function noticeNewResearchDecisions(items: ResearchAttentionItem[]): void {
  const session = getSession(ASSISTANT_SESSION_ID);
  if (!session || session.archived_at || isSessionWorkActive(session.id)) return;
  const seen = db.prepare('SELECT 1 FROM assistant_seen_decisions WHERE id=?');
  const pending = items.filter(item => !item.source && !item.decision.answer && !seen.get(item.decision.id)).slice(0, 8);
  if (!pending.length) return;
  db.exec('BEGIN');
  try {
    const content = pending.map(({ sessionTitle, decision }) => `**${sessionTitle}**\n${decision.question}`).join('\n\n');
    const id = randomUUID();
    createMessage({ id, session_id: session.id, role: 'assistant', model: null, author_agent_id: null,
      content: content + '\n\n可以在「待办」里回到对应任务作答。', created_at: new Date().toISOString(), tool_calls: null });
    const mark = db.prepare('INSERT OR IGNORE INTO assistant_seen_decisions (id) VALUES (?)');
    for (const { decision } of pending) mark.run(decision.id);
    updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function startAssistantWatch(readAttention: () => ResearchAttentionItem[]): () => void {
  const followups = setInterval(() => {
    try { checkPersonal(); }
    catch (error) { console.warn('[Assistant] 跟进检查失败', error); }
  }, 5000);
  followups.unref();
  const timer = setInterval(() => {
    if (!getSession(ASSISTANT_SESSION_ID)) return;
    try { noticeNewResearchDecisions(readAttention()); }
    catch (error) { console.warn('[Assistant] 无法同步新的待办', error); }
  }, 20_000);
  timer.unref();
  return () => { clearInterval(timer); clearInterval(followups); };
}
