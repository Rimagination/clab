import { randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID as owner, isAssistantChat } from '../../shared/assistant-session.js';
import type { PersonalAction, PersonalItem, PersonalKind, PersonalRepeat, PersonalSnapshot } from '../../shared/personal-agent.js';
import db, { createMessage, getLatestSessionRun, getSession, withTransaction } from '../db.js';
import { redactForStorage } from '../kb/redact.js';
import { isSessionWorkActive } from '../run-hub.js';
import { listPendingPermissionMeta } from '../agents/permissionMeta.js';
import { canReview, noteCollected, noteSummarized, rememberTaskOrigin, settleReviews, startReview, type ReviewTask } from './auto-review.js';
import { hasPendingQuestionsFrom } from './messaging.js';

// Keep ownership and the exact run, independent of the model and its native thread.
// A missing target must never turn a watch into a reminder or follow a namesake.
db.exec(`
  CREATE TABLE IF NOT EXISTS assistant_followups (
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, title TEXT NOT NULL, target TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    run TEXT, due INTEGER, repeat TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1, notice TEXT, finished INTEGER, outcome TEXT,
    delivery TEXT, automatic INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS assistant_one_watch ON assistant_followups(target) WHERE finished IS NULL;
  CREATE INDEX IF NOT EXISTS assistant_open_items ON assistant_followups(finished);
  CREATE TABLE IF NOT EXISTS assistant_return_messages (
    message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    item INTEGER NOT NULL REFERENCES assistant_followups(id) ON DELETE CASCADE,
    delivery TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS assistant_reminder_notices (
    message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    item INTEGER NOT NULL REFERENCES assistant_followups(id) ON DELETE CASCADE
  );
`);

interface Entry {
  owner: string;
  id: number; version: number; kind: PersonalKind; title: string; target: string | null;
  run: string | null; due: number | null; repeat: PersonalRepeat; paused: number;
  notice: string | null; finished: number | null; outcome: string | null; delivery: string | null; automatic: number;
}

const open = () => db.prepare('SELECT * FROM assistant_followups WHERE finished IS NULL ORDER BY id DESC').all() as unknown as Entry[];
const plain = (text: string) => redactForStorage(text).text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 350);
const quoted = (text: string) => text.replace(/([\\`*_[\]<>~|])/g, '\\$1');
export const localTime = (ms: number) => new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(ms);
const label = (row: Entry) => '第 ' + row.id + ' 项「' + quoted(row.title) + '」';
const repeatNames = { once: '', daily: '每天', weekdays: '每个工作日', weekly: '每周' };
const observed = (row: Entry, now: number): PersonalItem => {
  const item: PersonalItem = {
    id: row.id, owner: row.owner, version: row.version, title: row.title, kind: row.kind, repeat: row.repeat,
    due: row.due ?? undefined, target: row.target ?? undefined, paused: !!row.paused,
    state: row.due && row.due <= now ? 'overdue' : 'waiting',
  };
  if (row.finished) return { ...item, state: 'done', summary: row.outcome ?? undefined };
  if (!row.target || row.paused) return item;
  const target = getSession(row.target);
  if (!target || target.archived_at) return { ...item, state: 'blocked', summary: '原会话已归档，已结束跟进。' };
  if (!row.run) return item;
  // Never read "the latest reply": another question might already have been answered.
  const run = db.prepare(`SELECT r.status, u.status AS result,
      CASE WHEN p.id IS NOT NULL THEN substr(m.content,1,800) END AS answer
    FROM runs r LEFT JOIN turn_usage u ON u.id=r.id AND u.session_id=r.session_id
    LEFT JOIN messages p ON p.id=u.prompt_id AND p.session_id=r.session_id AND p.role='user'
    LEFT JOIN messages m ON m.id=u.message_id AND m.session_id=r.session_id AND m.role='assistant'
    WHERE r.id=? AND r.session_id=?`).get(row.run, row.target) as { status: string; result?: string; answer?: string } | undefined;
  if (target.paused_message_id && getLatestSessionRun(row.target)?.id === row.run) return { ...item, state: 'suspended' };
  if (run?.status === 'running' || isSessionWorkActive(row.target) && getLatestSessionRun(row.target)?.id === row.run) {
    if (listPendingPermissionMeta().some(o => o.sessionId === row.target)) return { ...item, state: 'approval' };
    if (hasPendingQuestionsFrom(row.target)) return { ...item, state: 'question' };
    return item.state === 'overdue' ? item : { ...item, state: 'working' };
  }
  if (run?.status === 'finished' && run.result === 'ok' && run.answer?.trim()) {
    return { ...item, state: 'ready', summary: '本轮有了回复。' + plain(run.answer) + (run.answer.length > 350 ? '…' : '') };
  }
  const why = run?.status === 'failed' ? '执行失败' : run?.status === 'interrupted' ? '运行中断'
    : run?.status === 'stopped' ? '执行已停止' : '没能核实这一轮的结果';
  return { ...item, state: 'blocked', summary: why + '，请查看原会话。' };
};

export function personalSnapshot(now = Date.now(), controller?: string): PersonalSnapshot {
  const recent = db.prepare(`SELECT * FROM assistant_followups WHERE finished IS NOT NULL AND outcome IS NOT NULL
    AND (? IS NULL OR owner=?) ORDER BY finished DESC, id DESC LIMIT 6`).all(controller ?? null, controller ?? null) as unknown as Entry[];
  const priority = (item: PersonalItem) => item.paused ? 3 : ['approval', 'question', 'overdue', 'blocked'].includes(item.state) ? 0 : item.due ? 1 : 2;
  const items = open().filter(row => !controller || row.owner === controller).map(row => observed(row, now)).sort((a, b) =>
    priority(a) - priority(b) || (a.due ?? Infinity) - (b.due ?? Infinity));
  return { items, recent: recent.map(row => observed(row, now)) };
}

const reasons = {
  approval: '正在等你审批，请到「需要我」核对。', question: '执行者有问题待答复，请查看「需要我」。',
  suspended: '原任务已暂停，继续后我会接着跟进。', overdue: '已经到约定时间，还没有可核实的结果。',
  working: '正在执行', waiting: '等待中', ready: '有了回复', blocked: '需要处理', done: '已结束',
};

export function personalBrief(onlyCurrent = false, controller: string = owner) {
  const { items, recent } = personalSnapshot(Date.now(), controller);
  const line = (item: PersonalItem) => [
    '第 ' + item.id + ' 项「' + quoted(item.title) + '」',
    item.due ? repeatNames[item.repeat] + ' ' + localTime(item.due) : '',
    item.paused ? '已暂停跟进' : item.summary ? quoted(item.summary) : reasons[item.state],
  ].filter(Boolean).join('  ');
  return [
    items.length && '我在跟进\n' + items.map(line).join('\n'),
    !onlyCurrent && recent.length && '最近的结果\n' + recent.slice(0, 3).map(line).join('\n'),
  ].filter(Boolean).join('\n\n');
}

function validDue(value: unknown, now: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > now && value < 8640000000000000;
}
export function changePersonal(input: PersonalAction, delivery?: string, now = Date.now(), controller?: string): string {
  const assistant = getSession(controller ?? owner);
  if (!assistant || assistant.archived_at) throw new Error('请先恢复「我的助理」。');
  const items = open();
  if (input.action === 'add') {
    const { target, kind, due, repeat = 'once' } = input;
    if (!['watch', 'todo', 'reminder'].includes(kind) || (kind !== 'watch' && target !== undefined) ||
      (kind !== 'reminder' && repeat !== 'once') || typeof repeat !== 'string' || !Object.hasOwn(repeatNames, repeat)) throw new Error('跟进方式无效。');
    if ((due !== undefined || kind === 'reminder') && !validDue(due, now)) throw new Error('请指定未来的提醒时间。');
    const session = typeof target === 'string' && !isAssistantChat(target) ? getSession(target) : undefined;
    if (kind === 'watch' && (!session || session.kind !== 'direct' || session.archived_at)) throw new Error('请选择一个可用的普通单聊。');
    const title = session ? session.title.trim() : typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 300 || redactForStorage(title).redactedCount) throw new Error('请用 300 字以内的文字说明事项，不要包含凭据。');
    const duplicate = items.find(item => target ? item.target === target :
      item.owner === assistant.id && item.kind === kind && item.title === title && item.due === (due ?? null) && item.repeat === repeat);
    if (duplicate && duplicate.owner !== assistant.id) {
      if (target) throw new Error('该会话已有跟进，请从「我的跟进」管理。');
    } else if (duplicate) {
      if (target || delivery) db.prepare(`UPDATE assistant_followups SET automatic=0, delivery=coalesce(?, delivery),
        due=coalesce(?, due), version=version+1 WHERE id=?`).run(delivery ?? null, due ?? null, duplicate.id);
      return label(duplicate) + (duplicate.paused ? '已暂停，可说「恢复跟进」。' : '已在跟进中。');
    }
    if (items.length >= 50) throw new Error('已有 50 项跟进，请先完成或取消一些事项。');
    const latest = target ? getLatestSessionRun(target) : undefined;
    const run = latest && (latest.status === 'running' || session?.paused_message_id) ? latest.id : null;
    const result = db.prepare(`INSERT INTO assistant_followups(owner,kind,title,target,run,due,repeat,delivery) VALUES(?,?,?,?,?,?,?,?)`)
      .run(assistant.id, kind, title, target ?? null, run, due ?? null, repeat, delivery ?? null);
    const timing = due ? localTime(due) + (repeat === 'once' ? '' : '起，' + repeatNames[repeat] + '同一时间') : '';
    const ack = kind === 'watch' ? (run ? '我会跟进当前这轮。' : '会话空闲，我会跟进下一轮。') +
      '有回复或遇到阻碍时告诉你。' + (due ? timing + ' 前还没结果也会提醒你。' : '') :
      due ? '我会在' + timing + '提醒你。' : '已记下，办好后可以告诉我「完成第 ' + result.lastInsertRowid + ' 项」。';
    return '第 ' + result.lastInsertRowid + ' 项「' + quoted(title) + '」' + ack + (due ? '按本机时间，离线时会在 Clab 恢复后补提醒。' : '');
  }
  const row = items.find(item => item.id === input.id);
  if (!row || controller && row.owner !== controller || row.version !== input.version) throw new Error('跟进内容已变化，请刷新后再试。');
  const edit = (fields: string, value: number | null) => {
    db.prepare('UPDATE assistant_followups SET ' + fields + ', automatic=0, version=version+1 WHERE id=?').run(value, row.id);
  };
  switch (input.action) {
    case 'cancel':
    case 'done': {
      if (input.action === 'done' && row.kind !== 'todo') throw new Error('只能将个人待办标为完成。');
      if (input.action === 'cancel') db.prepare('DELETE FROM assistant_followups WHERE id=?').run(row.id);
      else {
        edit("finished=?, outcome='你已标记完成。'", now);
        db.prepare('DELETE FROM assistant_return_messages WHERE item=?').run(row.id);
      }
      return label(row) + (input.action === 'done' ? '已完成。' : '已取消跟进。' + (row.target ? '原任务不受影响。' : ''));
    }
    case 'pause':
    case 'resume':
      edit('paused=?', input.action === 'pause' ? 1 : 0);
      return label(row) + (input.action === 'pause' ? '已暂停跟进。' : '已恢复跟进。');
    case 'move':
      if (!validDue(input.due, now)) throw new Error('请指定未来的提醒时间。');
      db.prepare('DELETE FROM assistant_reminder_notices WHERE item=?').run(row.id);
      db.prepare('DELETE FROM assistant_return_messages WHERE item=?').run(row.id);
      edit('due=?, notice=NULL', input.due!);
      return label(row) + '改到 ' + localTime(input.due!) + ' 提醒。' + (row.paused ? '当前仍暂停。' : '');
    default: throw new Error('无效的跟进操作。');
  }
}

// Bind the very first matching turn before streaming. Even two fast successive
// runs between timer ticks cannot replace the one the user asked to follow.
export function attachPersonalRun(target: string, run: string, resumeMessage?: string) {
  db.prepare(`UPDATE assistant_followups SET run=?, notice=NULL, version=version+1
    WHERE target=? AND finished IS NULL AND (run IS NULL OR run IN (
      SELECT id FROM turn_usage WHERE session_id=? AND prompt_id=?
    ))`).run(run, target, target, resumeMessage ?? null);
}

export function trackDelegation(target: string, controller: string = owner, callerRun?: string) {
  rememberTaskOrigin(target, callerRun, controller);
  const session = getSession(target);
  const run = getLatestSessionRun(target);
  if (!session || !run || !getSession(controller) || open().length >= 50) return;
  db.prepare(`INSERT OR IGNORE INTO assistant_followups(owner,kind,title,target,run,repeat,automatic)
    VALUES(?, 'watch', ?, ?, ?, 'once', 1)`).run(controller, plain(session.title), target, run.id);
}

// Skip a separate proactive bubble if the foreground assistant already fetched
// the answer. Explicit watches still produce their own receipt.
export function collectedDelegation(target: string, reply: string) {
  const row = db.prepare(`SELECT * FROM assistant_followups WHERE automatic=1 AND target=? AND finished IS NULL
    AND run IN (SELECT id FROM turn_usage WHERE session_id=? AND message_id=? AND status='ok')`)
    .get(target, target, reply) as unknown as Entry | undefined;
  if (!row) return;
  const item = observed(row, Date.now());
  if (item.state === 'ready' && item.summary) {
    noteCollected(target, row.owner);
    db.prepare('UPDATE assistant_followups SET finished=?, outcome=? WHERE id=?').run(Date.now(), item.summary, row.id);
  }
}

export function nextDue(due: number, repeat: PersonalRepeat, now: number) {
  if (repeat === 'once') return null;
  const start = new Date(due);
  const next = new Date(now);
  next.setHours(start.getHours(), start.getMinutes(), start.getSeconds(), 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  if (repeat === 'weekly') next.setDate(next.getDate() + (start.getDay() - next.getDay() + 7) % 7);
  if (repeat === 'weekdays') while (next.getDay() === 0 || next.getDay() === 6) next.setDate(next.getDate() + 1);
  return next.getTime();
}

function say(owner: string, content: string, now: number) {
  const id = randomUUID();
  createMessage({ id, session_id: owner, role: 'assistant', content, model: null,
    author_agent_id: null, tool_calls: null, created_at: new Date(now).toISOString() });
  db.prepare('UPDATE sessions SET sdk_session_id=NULL, sdk_thread_permission=NULL WHERE id=?').run(owner);
  return id;
}

/** The assistant has reported this run itself, or could not and the summary takes over. */
function concludeReview(owner: string, target: string, run: string, announce: boolean, now: number) {
  const row = db.prepare('SELECT * FROM assistant_followups WHERE owner=? AND target=? AND run=? AND automatic=1 ORDER BY id DESC LIMIT 1')
    .get(owner, target, run) as unknown as Entry | undefined;
  if (!row) return;
  const item = observed(row, now);
  const summary = item.summary || reasons[item.state];
  if (!row.finished) db.prepare('UPDATE assistant_followups SET notice=?, finished=?, outcome=?, version=version+1 WHERE id=?')
    .run(item.state, now, summary, row.id);
  if (announce) say(owner, label(row) + '\n' + quoted(summary), now);
}

export function checkPersonal(now = Date.now()) {
  settleReviews((controller, target, run, announce) => concludeReview(controller, target, run, announce, now));
  const reviews: ReviewTask[] = [];
  for (const row of open()) {
    if (!isAssistantChat(row.owner) || row.paused || isSessionWorkActive(row.owner)) continue;
    const assistant = getSession(row.owner);
    if (!assistant || assistant.archived_at) continue;
    const item = observed(row, now);
    const terminal = item.state === 'ready' || item.state === 'blocked';
    if (item.state === 'waiting' || item.state === 'working' || row.notice === item.state) continue;
    // Wake the assistant to check its own assignments. Anything it cannot check falls through to the summary.
    if (terminal && row.automatic && row.target && canReview(row.target, row.run, row.owner)) {
      reviews.push({ owner: row.owner, target: row.target, run: row.run!, title: row.title });
      continue;
    }
    const triggered = item.state === 'overdue';
    const due = triggered && row.due ? nextDue(row.due, row.repeat, now) : null;
    const finished = terminal || (row.kind === 'reminder' && !due);
    const summary = item.summary || (triggered && !row.target ? '到提醒时间了。' : reasons[item.state]);
    const body = label(row) + (triggered && row.due ? '（' + localTime(row.due) + '）' : '') + '\n' + quoted(summary);
    withTransaction(() => {
      const claim = db.prepare(`UPDATE assistant_followups SET notice=?, due=?, finished=?, outcome=?, version=version+1
        WHERE id=? AND version=? AND finished IS NULL AND paused=0`)
        .run(due ? null : item.state, triggered ? due : row.due, finished ? now : null, finished ? summary : null, row.id, row.version);
      if (!claim.changes) return;
      const id = say(row.owner, body, now);
      if (terminal && row.automatic && row.target && row.run) noteSummarized(row.target, row.run);
      if (row.delivery) db.prepare('INSERT INTO assistant_return_messages VALUES(?,?,?)').run(id, row.id, row.delivery);
      if (triggered) db.prepare('INSERT INTO assistant_reminder_notices VALUES(?,?)').run(id, row.id);
      if (terminal) db.prepare('DELETE FROM assistant_reminder_notices WHERE item=?').run(row.id);
      db.prepare(`DELETE FROM assistant_followups WHERE id IN (
        SELECT id FROM assistant_followups WHERE finished IS NOT NULL ORDER BY finished DESC, id DESC LIMIT -1 OFFSET 50
      )`).run();
    });
  }
  startReview(reviews);
}

// The local inbox only. Fleet snapshots must never include private reminder text.
export function personalNotices() {
  return db.prepare(`SELECT m.id, m.session_id AS sessionId, m.created_at AS at, f.title, 'personal' AS kind
    FROM assistant_reminder_notices n JOIN messages m ON n.message=m.id
    JOIN assistant_followups f ON f.id=n.item JOIN sessions s ON s.id=f.owner
    WHERE s.archived_at IS NULL AND f.paused=0 AND (f.kind='reminder' OR f.finished IS NULL)
    ORDER BY m.created_at DESC LIMIT 50`).all();
}

// Only a WeChat-originated request gets a private delivery key. The actual
// transport token stays in the existing per-user binding file.
export function pendingPersonalReply(keys: string[]) {
  if (!keys.length || getSession(owner)?.archived_at) return;
  return db.prepare(`SELECT r.message, r.delivery, m.content FROM assistant_return_messages r
    JOIN messages m ON m.id=r.message JOIN assistant_followups f ON f.id=r.item
    WHERE f.paused=0 AND r.delivery IN (SELECT value FROM json_each(?)) ORDER BY r.rowid LIMIT 1`)
    .get(JSON.stringify(keys)) as { message: string; delivery: string; content: string } | undefined;
}

export function finishPersonalReply(message: string) {
  db.prepare('DELETE FROM assistant_return_messages WHERE message=?').run(message);
}

export function activeDeliveryKeys(): Set<string> {
  return new Set(db.prepare(`SELECT delivery FROM assistant_followups WHERE finished IS NULL AND delivery IS NOT NULL
    UNION SELECT delivery FROM assistant_return_messages`).all().map(row => String(row.delivery)));
}
