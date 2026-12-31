import { createHash, randomUUID } from 'node:crypto';
import type { UpcomingPlan } from '../../shared/personal-agent.js';
import { splitChatAttachments } from '../../shared/pasted-image.js';
import db, { withTransaction } from '../db.js';
import { eligible, settings } from './learning-access.js';
import { safeLearningSource } from './observations.js';
import { ASSISTANT_SESSION_ID, isAssistantTopic } from '../../shared/assistant-session.js';
import { changePersonal } from './personal.js';
import { personalTime } from './personal-time.js';

const minute = 60_000;
const hour = 60 * minute;
const lead = 30 * minute;
const horizon = 7 * 24 * hour;

// Keep references, not a second transcript. A reminder is a separate, explicit
// choice. Never update it again once the user has edited it in Follow-ups.
db.exec(`
  CREATE TABLE IF NOT EXISTS assistant_plans (
    id TEXT PRIMARY KEY, message TEXT UNIQUE NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    answer TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    latest TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    agent TEXT NOT NULL, latest_agent TEXT NOT NULL, started INTEGER NOT NULL, due INTEGER NOT NULL,
    fingerprint TEXT NOT NULL, quiet INTEGER NOT NULL DEFAULT 0,
    reminder INTEGER REFERENCES assistant_followups(id) ON DELETE SET NULL, version INTEGER
  );
  CREATE INDEX IF NOT EXISTS assistant_plans_due ON assistant_plans(due);
`);

const when = /(?:今天|明天|后天|明早|明晚|今晚|(?:下|本)?(?:周|星期)[一二三四五六日天]|\d{4}-\d{1,2}-\d{1,2})(?:凌晨|早上|上午|中午|下午|晚上)?(?:[零一二两三四五六七八九十\d]+点(?:半|\d{1,2}分?)?|\d{1,2}:\d\d)/g;
const topic = /^(?:开|参加|主持|出席|做(?:汇报|演示|报告|答辩)|提交|交付|交|发给|发送|回复|答复|完成|汇报|演示|答辩|面试|上台|讲)/;
const valid = (raw: string) => raw.length <= 500 && safeLearningSource(raw) &&
  !/[\r\n“”「」"'<>@{}\\/\x60]|https?:|转述|示例|如果|假如|假设|比如|例如|举例|翻译|转发|提醒我|不(?:要|用|必|想|会|确定)|别再|也许|可能|要不要|打算|考虑|暂定|说不定|好像|要是|能否|是否|大概|左右|点多|北京时间|时区|当地时间|美东|UTC|GMT/i.test(raw);
const normalize = (raw: string) => raw.normalize('NFKC').replace(/[ \t]/g,'').trim();
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const body = (content: string) => splitChatAttachments(content)?.text ?? content;

function deadline(time: string, at: number) {
  // "三点" without a period is too ambiguous to turn into a 03:00 reminder.
  if (/(?:天|[一二三四五六日]|-\d{1,2})[一二两三四五六1-6]点/.test(time)) return;
  const due = personalTime(time, at)?.due;
  if (due && due > at && due - at <= horizon) return due;
}

export function detectPlan(raw: string, at: number) {
  if (!valid(raw)) return;
  const line = normalize(raw);
  const times = line.match(when);
  if (times?.length !== 1 || /改到|推迟|取消|改成|延到|改期|提前到|已经?完成|不用跟进|别提醒|无需提醒/.test(line)) return;
  const due = deadline(times[0], at);
  if (!due) return;
  // Only the speaker's own firm intention in the opening clause. Skip questions,
  // quoted plans, ambiguous times and requests addressed to another person.
  const first = line.split(/[,。!;？?]/, 1)[0];
  if (/[?？]/.test(line[first.length] ?? '') || !first.includes(times[0])) return;
  const [before, after] = first.split(times[0]);
  if (!/^(?:我(?:们)?(?:必须|得|需要|要|会)?(?:在)?|在?)$/.test(before) ||
      !before.includes('我') && !/^我(?:们)?(?:必须|得|需要|要|会)/.test(after)) return;
  const title = after.replace(/^(?:之?前)?(?:我们?)?(?:必须|得|需要|要|会)?(?:去)?/, '');
  if (!topic.test(title) || !/^[\p{L}\p{N}《》、_-]{2,36}$/u.test(title) ||
      /了吗|[吧呢吗]|怎么办|的话|能不能|已经|取消|不去|还没|再说|可不可以|怎么|请你|帮我|或者|还是|下次/.test(title)) return;
  const kind: UpcomingPlan['kind'] = /^(?:回复|答复)/.test(title) ? 'reply'
    : /^(?:开|参加|主持|出席|汇报|演示|答辩|面试|上台|讲)|(?:组会|开会|汇报|答辩|面试|演示)$/.test(title) ? 'meeting' : 'delivery';
  if (/^开/.test(title) && !/^开(?:.{0,12}会|课|讲座|讨论|评审|答辩|研讨|演示|汇报)$/.test(title)) return;
  return { due, title, kind };
}

type PlanRow = {
  id: string; message: string; answer: string; latest: string; session: string;
  agent: string; latest_agent: string; started: number; due: number; quiet: number;
  fingerprint: string; original: string; reminder: number | null; version: number | null;
};

function plans(now: number, session?: string) {
  const where = session ? 'AND s.id=?' : 'AND p.quiet<=? AND p.due<=?';
  const rows = db.prepare(`SELECT p.*,s.id AS session,substr(m.content,1,4097) AS original
    FROM assistant_plans p JOIN messages m ON m.id=p.message
    JOIN messages a ON a.id=p.answer AND a.session_id=m.session_id AND a.role='assistant'
    JOIN messages u ON u.id=p.latest AND u.session_id=m.session_id AND u.role='user' AND u.author_agent_id IS NULL
    JOIN sessions s ON m.session_id=s.id WHERE p.due>? AND m.role='user' AND m.author_agent_id IS NULL
    AND s.kind='direct' AND s.archived_at IS NULL ${where} ORDER BY p.due,p.started DESC LIMIT 100`)
    .all(now, ...(session ? [session] : [now,now + 36 * hour])) as unknown as PlanRow[];
  if (!rows.length) return [];
  const allow = eligible();
  return rows.flatMap(row => {
    if (!allow(row.session, row.agent) || !allow(row.session, row.latest_agent) || row.original.length > 4096) return [];
    const text = body(row.original);
    if (digest(text) !== row.fingerprint) return [];
    const plan = detectPlan(text, row.started);
    return plan ? [{ ...row, title:plan.title, kind:plan.kind }] : [];
  });
}

function revise(row: PlanRow, due: number | undefined, message: string, agent: string, at: number) {
  let version = row.version;
  if (row.reminder && version) {
    const linked = db.prepare(`SELECT 1 FROM assistant_followups WHERE id=? AND version=? AND kind='reminder'
      AND finished IS NULL AND paused=0 AND repeat='once'`).get(row.reminder, version);
    if (linked) {
      if (due && due - lead > at) {
        changePersonal({ action:'move', id:row.reminder, version, due:due - lead }, undefined, at);
        version++;
      } else {
        changePersonal({ action:'cancel', id:row.reminder, version }, undefined, at);
        version = null;
      }
    } else version = null;
  }
  if (!due) db.prepare('DELETE FROM assistant_plans WHERE id=?').run(row.id);
  else db.prepare(`UPDATE assistant_plans SET id=?, latest=?, latest_agent=?, due=?, quiet=?, version=? WHERE id=?`)
    .run(randomUUID(), message, agent, due, version ? due : 0, version, row.id);
}

// Called only from observeTurn, after desktop origin, success and privacy checks.
export function observePlan(session: string, message: string, answer: string, agent: string, raw: string, at: number) {
  if (!valid(raw)) return;
  const text = normalize(raw).replace(/[。!]$/, '');
  const plan = detectPlan(raw, at);
  const move = text.match(/^(?:把)?(.{2,36}?)(?:改到|改成|改在|改期到|推迟到|延到|提前到)(.+?)了?$/);
  const closed = text.match(/^(?:我)?(.{2,36}?)(?:已经?)?(?:取消|结束|完成|办完|交完|发出|发完)了?$/)
    ?? text.match(/^(?:我)?(.{2,36}?)(?:已经?(?:提交|交|回复)了?|(?:提交|交|回复)了)$/)
    ?? text.match(/^(?:我)?(?:(?:已经|已)(?:取消|完成|提交|交|发出|回复)了?|(?:取消|完成|提交|交|发出|回复)了)(.{2,36}?)了?$/);
  if (!plan && !move && !closed) return;
  withTransaction(() => {
    db.prepare('DELETE FROM assistant_plans WHERE due<=?').run(at);
    const active = plans(at, session);
    if (plan) {
      if (active.some(x => x.title === plan.title && x.due === plan.due)) return;
      db.prepare(`INSERT OR IGNORE INTO assistant_plans(id,message,answer,latest,agent,latest_agent,started,due,fingerprint)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), message, answer, message, agent, agent, at, plan.due, digest(raw));
      return;
    }
    const subject = (move ?? closed)![1];
    const matches = active.filter(x => subject === x.title ||
      subject.length >= 2 && subject === x.title.replace(/^(?:开|参加|主持|出席|提交|交付|交|完成|回复|发送|做)/, ''));
    if (matches.length !== 1) return;
    const due = move && move[2].match(when)?.[0] === move[2] ? deadline(move[2], at) : undefined;
    if (move && !due) return;
    revise(matches[0], due, message, agent, at);
  });
}

function pointsFrom(answer: string) {
  if (answer.length > 4096 || !safeLearningSource(answer)) return [];
  const lines = answer.split(/[\r\n。；！]+/).map(line => line.replace(/^\s*(?:[-*]|\d+[.、])?\s*/, '').replace(/\*\*/g,'').trim());
  return [...new Set(lines.filter(line => line.length >= 4 && line.length <= 80 &&
    !/[@<>\\/\x60]|https?:|已(?:经)?(?:确认|解决|核实|完成)|无需|不用|不需要|不必|不再|没有待/.test(line) &&
    /待确认|需(?:要)?(?:再|先)?(?:确认|核对|补充|补齐)|尚缺|还缺|尚未|待核实|还差|待补|[?？]$/.test(line)))].slice(0, 3);
}

export function upcomingPlan(now = Date.now()): UpcomingPlan | undefined {
  if (!settings().enabled) return;
  const row = plans(now)[0];
  if (!row) return;
  const answer = db.prepare('SELECT substr(content,1,4097) AS text FROM messages WHERE id=?').get(row.answer);
  return { id:row.id, messageId:row.latest, answerId:row.answer, sessionId:row.session,
    kind:row.kind, title:row.title, due:row.due, points:pointsFrom(String(answer?.text ?? '')) };
}

export function changePlan(action: string, id: string, now = Date.now()) {
  return withTransaction(() => {
    const plan = upcomingPlan(now);
    if (!plan || plan.id !== id) throw new Error('这条安排有变化，请重新查看。');
    const { due, title } = plan;
    if (action === 'planRemind') {
      if (due - lead <= now) throw new Error('距约定时间不足半小时，请重新查看。');
      const reminder = '准备' + title;
      const owner = isAssistantTopic(plan.sessionId) ? plan.sessionId : ASSISTANT_SESSION_ID;
      const exists = db.prepare("SELECT 1 FROM assistant_followups WHERE kind='reminder' AND title IN (?,?) AND due=? AND owner=? AND finished IS NULL")
        .get(title, reminder, due - lead, owner);
      if (exists) throw new Error('这个时间已有相同提醒。');
      changePersonal({ action:'add', kind:'reminder', title:reminder, due:due - lead }, undefined, now, owner);
      db.prepare('UPDATE assistant_plans SET quiet=due, reminder=last_insert_rowid(), version=1 WHERE id=?').run(id);
    } else if (action === 'planLater' || action === 'planDismiss' || action === 'planDraft') {
      const quiet = action === 'planLater' ? Math.min(now + hour, due - lead) : due;
      if (quiet <= now) throw new Error('已临近约定时间。');
      db.prepare('UPDATE assistant_plans SET quiet=?, id=? WHERE id=?').run(quiet, randomUUID(), id);
    } else throw new Error('无法识别安排操作。');
    return plan;
  });
}
