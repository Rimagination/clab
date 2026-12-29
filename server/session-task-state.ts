import { createHash } from 'node:crypto';
import db from './db.js';
import { fieldOf, passageAround, taskKind } from './context-policy.js';
import { completedHistoryRows, isFailedAssistantRow, visibleText, type HistorySourceRow } from './history.js';
import { withoutAttachmentPaths } from './handoff-attachments.js';

type Row = HistorySourceRow & { session_id?: string };
type Kind = NonNullable<ReturnType<typeof taskKind>> | 'goal';
type Span = { kind: Kind; start: number; length: number };
export interface TaskFact {
  kind: Kind;
  messageId: string;
  round: number;
  role: 'user' | 'assistant';
  text: string;
  inferred?: boolean;
  field?: string;
  supersededBy?: string;
}
const labels: Record<Kind, string> = {
  goal: '初始请求', constraint: '约束', decision: '决定', correction: '更正',
  done: '已完成', pending: '待办', blocked: '阻塞', progress: '进度',
};

// Parse only short statements outside quoted material. Large logs, code and
// document sections are handled by the existing evidence and record readers.
function parse(role: TaskFact['role'], text: string): Span[] {
  const result: Span[] = [];
  let fence = '';
  for (const match of text.matchAll(/[^\n]+/g)) {
    const line = match[0];
    const marker = line.trimStart().match(/^(?:~~~|\x60{3})/)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (fence === marker) fence = '';
      continue;
    }
    if (fence || /^\s*(?:>|#{1,6}\s|\|)/.test(line) || line.length > 2400) continue;
    for (const part of line.matchAll(/[^。！!；;？?]+[。！!；;？?]?/gu)) {
      const value = part[0].trim();
      if (!value || value.length > 240) continue;
      const kind = role === 'user' && /^(?:目标|任务目标|goal)\s*[:：]/i.test(value) ? 'goal' : taskKind(role, value);
      if (kind) result.push({ kind, start: match.index! + part.index!, length: part[0].length });
      if (result.length === 24) return result;
    }
  }
  return result;
}

function keyOf(fact: TaskFact) {
  if (fact.role === 'user') return fieldOf(fact.text.replace(/^(更正|纠正|correction)\s*[,，:：]\s*/i, ''));
  // Tie lifecycle transitions only to explicit, identical task identifiers.
  return fact.text.match(/(?:^|\s)([a-z][a-z0-9_]*-\d+)\b/i)?.[1].toLowerCase();
}

// The caller selects the authorized rows, including branch and group filters.
// A cache hit can only index the identical, freshly redacted source string.
export function sessionTaskState(sessionId: string, source: Row[], group = false) {
  const scoped = source.filter(row => row.session_id === sessionId);
  const rows = withoutAttachmentPaths(group ? scoped : completedHistoryRows(scoped));
  const facts: TaskFact[] = [];
  const current = new Map<string, TaskFact>();
  const cached = new Map<string, { fingerprint: string; events: string }>();
  const writes: Array<[string, string, string]> = [];
  if (rows.length) {
    const subset = rows.length <= 8;
    const sql = 'SELECT message_id, fingerprint, events FROM session_task_events WHERE session_id=?' +
      (subset ? ' AND message_id IN (' + rows.map(() => '?').join(',') + ')' : '');
    try {
      const records = db.prepare(sql)
        .all(sessionId, ...(subset ? rows.map(row => row.id) : [])) as unknown as { message_id: string; fingerprint: string; events: string }[];
      for (const row of records) cached.set(row.message_id, row);
    } catch { /* Reconstruct from the supplied snapshot if the cache is unavailable. */ }
  }
  let round = 0;
  for (const row of rows) {
    const role = row.role;
    if (role !== 'user' && role !== 'assistant') continue;
    if (role === 'assistant' && isFailedAssistantRow(row)) continue;
    if (role === 'user') round++;
    const text = visibleText(row);
    if (!text) continue;
    const fingerprint = createHash('sha256').update('v3:' + role + ':').update(text).digest('hex');
    const old = cached.get(row.id);
    let spans: Span[] | undefined;
    if (old?.fingerprint === fingerprint) {
      try {
        const parsed: Span[] = JSON.parse(old.events);
        if (Array.isArray(parsed) && parsed.every(p => Object.hasOwn(labels, p.kind) &&
            Number.isInteger(p.start) && p.start >= 0 && p.length > 0 && p.start + p.length <= text.length)) spans = parsed;
      } catch { /* rebuild corrupt offsets from the visible message */ }
    }
    if (!spans) {
      spans = parse(role, text);
      writes.push([row.id, fingerprint, JSON.stringify(spans)]);
    }
    const origin = { round, messageId: row.id, role } as const;
    if (role === 'user' && round === 1 && !spans.some(span => span.kind === 'goal')) {
      const first = text.split('\n', 1)[0];
      const goal: TaskFact = { ...origin, kind: 'goal', inferred: true, text: passageAround(first, 0, 96) };
      goal.field = keyOf(goal);
      if (goal.field) current.set('user:' + goal.field, goal);
      // Do not present the same sentence twice as a goal and as a rule.
      if (!spans.some(s => s.start === 0 && s.length >= first.length)) facts.push(goal);
    }
    for (const span of spans) {
      const fact: TaskFact = { ...origin, kind: span.kind, text: text.slice(span.start, span.start + span.length).trim() };
      fact.field = keyOf(fact);
      if (fact.field) {
        const id = role + ':' + (role === 'assistant' ? (row.author_agent_id ?? '') + ':' : '') + fact.field;
        const previous = current.get(id);
        if (previous && (fact.kind === 'correction' || fact.kind === 'done' || fact.kind === 'blocked' || fact.kind === 'pending')) {
          previous.supersededBy = fact.messageId;
        }
        current.set(id, fact);
      }
      facts.push(fact);
    }
  }
  if (writes.length) {
    let opened = false;
    try {
      db.exec('SAVEPOINT task_event_update');
      opened = true;
      const write = db.prepare('INSERT OR REPLACE INTO session_task_events(session_id,message_id,fingerprint,events) ' +
        'SELECT session_id,id,?,? FROM messages WHERE session_id=? AND id=?');
      for (const [id, hash, spans] of writes) write.run(hash, spans, sessionId, id);
      db.exec('RELEASE task_event_update');
    } catch {
      if (opened) db.exec('ROLLBACK TO task_event_update; RELEASE task_event_update');
      // A derived index must never prevent a turn from being delivered.
    }
  }
  return facts;
}

export function taskLabel(fact: TaskFact) {
  return '第' + fact.round + '轮' + (fact.role === 'user' ? '用户' : '助手') + '·' + labels[fact.kind];
}
