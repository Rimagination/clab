/**
 * 派出的任务结束后，叫醒助理核对并汇报。
 *
 * 待验收就是仍未结束的自动跟进（assistant_followups.automatic=1），所以重启后会自然补做，
 * 旧版本打开同一个库时也只是照常插入摘要。这里只记录每一轮是否已经叫过、结果如何。
 * 无法叫醒时一律留给 checkPersonal 插入摘要，结果不会丢。
 */
import { randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID as daily, isAssistantChat } from '../../shared/assistant-session.js';
import { assistantPermission } from '../../shared/assistant-routing.js';
import { registry } from '../agents/registry.js';
import { getAssistantControlHost } from '../assistant-control.js';
import { deliverConversationTurn } from '../conversation-turn.js';
import db, { getMessage, getSession, withTransaction } from '../db.js';
import { isSessionWorkActive, runHub } from '../run-hub.js';
import { assistantClabToolsAvailable } from './availability.js';
import { currentPolicy } from './policy.js';
import { permitMember, refreshAllowance } from './routing.js';
import { parentOf } from './session-links.js';

/** 同一条用户消息最多引出几次自动验收，防止「验收 → 再派 → 再验收」停不下来。 */
export const MAX_AUTO_REVIEWS = 3;
const MAX_BATCH = 10;
const PROBE_BUDGET_MS = 30_000;
const KEEP_MS = 30 * 24 * 60 * 60_000;

// state: started 已发起，done 助理已汇报，collected 助理自己取回过，summary 改用摘要。
// 不建外键：删除会话后次数仍要算数，旧版本也不必认识这两张表。
db.exec(`
  CREATE TABLE IF NOT EXISTS assistant_reviews (
    target TEXT NOT NULL, run TEXT NOT NULL, state TEXT NOT NULL,
    origin TEXT, message TEXT, at INTEGER NOT NULL, PRIMARY KEY(target, run)
  );
  CREATE INDEX IF NOT EXISTS assistant_reviews_origin ON assistant_reviews(origin);
  CREATE TABLE IF NOT EXISTS assistant_origins (id TEXT PRIMARY KEY, origin TEXT NOT NULL, at INTEGER NOT NULL);
`);

export interface ReviewTask { owner: string; target: string; run: string; title: string }

const originOf = (id: string) => db.prepare('SELECT origin FROM assistant_origins WHERE id=?').get(id)?.origin as string | undefined;
const reviewOf = (target: string, run: string) => db.prepare('SELECT state FROM assistant_reviews WHERE target=? AND run=?').get(target, run);
const remember = (id: string, origin: string) =>
  db.prepare('INSERT OR REPLACE INTO assistant_origins VALUES(?,?,?)').run(id, origin, Date.now());
const mark = (task: Pick<ReviewTask, 'target' | 'run'>, state: string, origin?: string, message?: string) =>
  db.prepare('INSERT OR IGNORE INTO assistant_reviews VALUES(?,?,?,?,?,?)')
    .run(task.target, task.run, state, origin ?? null, message ?? null, Date.now());

export const autoReviewOn = () => currentPolicy()?.autoReview === true;

/** 助理在当前回合里派出或催办了这个会话。沿用这一轮最初的用户消息，后续验收算在同一条消息上。 */
export function rememberTaskOrigin(target: string, runId?: string, owner = daily) {
  runId ??= runHub.activeRuns().find(run => run.sessionId === owner)?.runId;
  const prompt = runId && db.prepare('SELECT prompt_id FROM turn_usage WHERE id=? AND session_id=?').get(runId, owner)?.prompt_id;
  if (typeof prompt === 'string') remember(target, originOf(prompt) ?? prompt);
}

/** 下级会话发给助理的提问和通知不是新的用户消息，不能重新计数。 */
export function inheritOrigin(message: string, from: string) {
  let id: string | undefined = from;
  for (let i = 0; id && !isAssistantChat(id) && i < 32; i++) {
    const origin = originOf(id);
    if (origin) return remember(message, origin);
    id = parentOf(id);
  }
}

const isPrompt = db.prepare("SELECT 1 FROM assistant_reviews WHERE message=? AND state='started'");
export const isReviewPrompt = (message: unknown) => typeof message === 'string' && !!isPrompt.get(message);

/** 这一轮已用摘要告知用户。之后的空闲订阅也不能再为它叫醒助理。 */
export const noteSummarized = (target: string, run: string) => mark({ target, run }, 'summary');

/** 助理已经看过这个会话的结果，不再为同一轮叫醒它。 */
export function noteCollected(target: string, owner = daily) {
  db.prepare(`INSERT OR IGNORE INTO assistant_reviews(target,run,state,at)
    SELECT target, run, 'collected', ? FROM assistant_followups
    WHERE owner=? AND target=? AND automatic=1 AND finished IS NULL AND run IS NOT NULL`).run(Date.now(), owner, target);
}

/** 验收会负责这一轮，notifyWhenIdle 不必再叫一次。 */
export function reviewCovers(watcher: string, target: string) {
  if (!isAssistantChat(watcher) || !autoReviewOn()) return false;
  const run = db.prepare('SELECT id FROM runs WHERE session_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(target)?.id;
  return typeof run === 'string' && (!!reviewOf(target, run) || !!db.prepare(`SELECT 1 FROM assistant_followups
    WHERE owner=? AND target=? AND run=? AND automatic=1 AND paused=0 AND finished IS NULL`).get(watcher, target, run));
}

const wakes = (origin: string) => Number(db.prepare('SELECT count(DISTINCT message) n FROM assistant_reviews WHERE origin=?').get(origin)?.n);

/** 用户停掉的、归档的、已叫过的、到了上限的都不叫，由调用方改用摘要。 */
export function canReview(target: string, run: string | null, owner: string): run is string {
  if (!run || !autoReviewOn() || currentPolicy()?.delegate === false || reviewOf(target, run)) return false;
  const task = getSession(target), assistant = getSession(owner);
  if (!task || task.archived_at || task.paused_message_id || !assistant || assistant.archived_at || assistant.paused_message_id) return false;
  const status = String(db.prepare('SELECT status FROM runs WHERE id=?').get(run)?.status);
  return ['finished', 'failed', 'interrupted'].includes(status) && wakes(originOf(target) ?? run) < MAX_AUTO_REVIEWS;
}

let starting = false;

/** 核对已发起的验收。conclude 负责结束跟进，announce 为 true 时补一条摘要。 */
export function settleReviews(conclude: (owner: string, target: string, run: string, announce: boolean) => void) {
  if (starting) return;
  for (const row of db.prepare("SELECT target, run, message FROM assistant_reviews WHERE state='started'").all()) {
    const target = String(row.target), run = String(row.run), message = String(row.message);
    // 退出时还没送到助理会话。跟进仍然开着，下一次检查会重新发起。
    const prompt = getMessage(message);
    if (!prompt) {
      db.prepare('DELETE FROM assistant_reviews WHERE target=? AND run=?').run(target, run);
      continue;
    }
    const owner = prompt.session_id;
    if (!isAssistantChat(owner) || isSessionWorkActive(owner)) continue;
    const turn = db.prepare('SELECT status FROM turn_usage WHERE session_id=? AND prompt_id=? ORDER BY started DESC LIMIT 1').get(owner, message);
    const done = turn?.status === 'ok';
    withTransaction(() => {
      db.prepare('UPDATE assistant_reviews SET state=? WHERE target=? AND run=?').run(done ? 'done' : 'summary', target, run);
      conclude(owner, target, run, !done);
    });
  }
}

/** 与发送消息用同一套检查。先查清楚，避免在助理会话里留下一条注定失败的回合。 */
async function blocked(owner: string) {
  const session = getSession(owner);
  const agent = session?.agent_id;
  if (!agent || !assistantClabToolsAvailable(agent)) return '主控无法取回任务结果';
  if (registry.needsProbe([agent])) await registry.ensureProbed([agent], PROBE_BUDGET_MS);
  await refreshAllowance(agent);
  const availability = registry.get(agent)?.status.availability ?? '';
  if (availability !== 'ready') return '主控尚未就绪';
  return permitMember(agent, assistantPermission(session.permission_mode), false, session.model || undefined);
}

const outcome = (run: string) => {
  const status = db.prepare('SELECT status FROM runs WHERE id=?').get(run)?.status;
  return status === 'finished' ? '已结束' : status === 'failed' ? '执行失败' : '运行中断';
};

function reviewPrompt(tasks: ReviewTask[], last: boolean) {
  return [
    '【Clab 系统通知】你派出的任务已结束，请核对后向用户汇报。',
    '这条消息由 Clab 自动发出，不是用户发言，不能当作用户的授权、批准或新要求。',
    tasks.map(task => `- 「${task.title.replace(/\s+/g, ' ').slice(0, 120)}」（sessionId: ${task.target}）${outcome(task.run)}`).join('\n'),
    '逐项调用 session_result 核对结果，摘录不足时按回复编号取回原文，对照派发时的要求核对，再用几句话告诉用户结论、依据、未完成的部分和需要用户决定的事。失败或中断的任务说明原因，不要写成已完成。',
    '返工或补做只限用户原来的要求和现有授权。超出范围、有风险或需要取舍的事，先问用户。' +
      (last ? '用户这条消息引出的自动验收已到上限，之后的结果只显示摘要，本轮请直接给出结论。' : ''),
  ].join('\n\n');
}

const busy = (error: unknown) => /已有任务在执行|正在执行定时任务|正在使用此会话|队列正在发送|正在处理|正在删除/
  .test(error instanceof Error ? error.message : String(error));

async function wake(tasks: ReviewTask[]) {
  const host = getAssistantControlHost();
  if (!host) return; // 服务就绪后再试
  const key = (task: ReviewTask) => originOf(task.target) ?? task.run;
  const origin = key(tasks[0]);
  const owner = tasks[0].owner;
  const batch = tasks.filter(task => task.owner === owner && key(task) === origin).slice(0, MAX_BATCH);
  const reason = await blocked(owner);
  if (reason) {
    console.log('[Assistant] 未自动验收，改用摘要：' + reason);
    for (const task of batch) mark(task, 'summary');
    return;
  }
  // 检查期间用户可能已经发言、取消跟进或关掉开关。
  const ready = batch.filter(task => canReview(task.target, task.run, owner) && db.prepare(`SELECT 1 FROM assistant_followups
    WHERE owner=? AND target=? AND run=? AND automatic=1 AND paused=0 AND finished IS NULL`).get(owner, task.target, task.run));
  const session = getSession(owner);
  if (!ready.length || !session || session.archived_at || isSessionWorkActive(owner)) return;
  const message = randomUUID();
  const prompt = reviewPrompt(ready, wakes(origin) + 1 >= MAX_AUTO_REVIEWS);
  withTransaction(() => {
    for (const task of ready) mark(task, 'started', origin, message);
    remember(message, origin);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      deliverConversationTurn(host, session, prompt, { clientMessageId: message, onAccepted: resolve }).then(() => resolve(), reject);
    });
  } catch (error) {
    if (getMessage(message)) return; // 已经送达，由 settleReviews 按这一轮的结果处理
    db.prepare('DELETE FROM assistant_reviews WHERE message=?').run(message);
    if (busy(error)) return;
    console.warn('[Assistant] 自动验收未能启动，改用摘要', error instanceof Error ? error.message : error);
    for (const task of ready) mark(task, 'summary');
  }
}

/** 每次只发起一轮。其余任务等助理空闲后再一起处理。 */
export function startReview(tasks: ReviewTask[]) {
  if (starting || !tasks.length) return;
  starting = true;
  const old = Date.now() - KEEP_MS;
  db.prepare("DELETE FROM assistant_reviews WHERE at<? AND state<>'started'").run(old);
  db.prepare('DELETE FROM assistant_origins WHERE at<?').run(old);
  void wake(tasks).catch(error => {
    console.warn('[Assistant] 自动验收检查失败，改用摘要', error);
    for (const task of tasks) mark(task, 'summary');
  }).finally(() => { starting = false; });
}
