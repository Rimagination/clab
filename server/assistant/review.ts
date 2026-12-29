import { draftSuffix, observe, preferencesIn } from './observations.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDirPath } from '../paths.js';
import type { ScheduleTask } from '../scheduler.js';
import { ASSISTANT_SESSION_ID as owner } from '../../shared/assistant-session.js';
import { isLearningDiscussion, type LearnedPattern, type PersonalLearning } from '../../shared/personal-agent.js';
import db, { getSession, withTransaction } from '../db.js';
import { eligible, settings } from './learning-access.js';
import { askReviewer, cleanExcerpt, reviewPrompt, reviewAgent, reviewerName } from './review-model.js';
import { checkReviewAllowance } from './routing.js';
import { redactOrFail } from '../kb/redact.js';
import { maxReviewChars, reserveReview, reviewBudget } from './review-budget.js';
import { configureNative, nativeAccess, nativeBatch, nativeStatus, syncNative, valueScore } from './review-native.js';

const day = 86400000;
const timeout = 180000;
type State = { enabled: number; legacy: number; next: number; last: number; lease: number; ticket: string; error?: string };
export type ReviewSource = LearnedPattern['sources'][number] & { at: number; answer: string; project: string | null; question?: string };
type Source = ReviewSource;
type Note = { id: string; label: string; kind: LearnedPattern['kind']; refs: string[]; offer?: string; draft?: string; at: number };
type Review = NonNullable<PersonalLearning['review']>;

// Only references are queued. Never duplicate a chat transcript. Once the
// initial history has been enrolled, accept new turns only via observeTurn.
db.exec(`
  CREATE TABLE IF NOT EXISTS assistant_review_state (
    id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0, legacy INTEGER NOT NULL,
    next INTEGER NOT NULL DEFAULT 0, last INTEGER NOT NULL DEFAULT 0,
    lease INTEGER NOT NULL DEFAULT 0, ticket TEXT NOT NULL DEFAULT '', error TEXT
  );
  INSERT OR IGNORE INTO assistant_review_state(id,legacy) SELECT 1,coalesce(max(rowid),0) FROM messages;
  CREATE TABLE IF NOT EXISTS assistant_review_inputs (
    message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    answer TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
    agent TEXT NOT NULL, at INTEGER NOT NULL, reviewed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS assistant_review_pending ON assistant_review_inputs(reviewed,at);
  CREATE TABLE IF NOT EXISTS assistant_review_notes (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, refs TEXT NOT NULL,
    offer TEXT, draft TEXT, at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS remove_review_evidence AFTER DELETE ON assistant_review_inputs
  BEGIN DELETE FROM assistant_review_notes WHERE EXISTS(SELECT 1 FROM json_each(refs) WHERE value=old.message); END;
`);

const state = () => db.prepare('SELECT * FROM assistant_review_state WHERE id=1').get() as unknown as State;
const add = db.prepare('INSERT OR IGNORE INTO assistant_review_inputs(message,answer,agent,at) VALUES(?,?,?,?)');

export function enqueueReview(message: string, answer: string, agent: string, at: number) {
  add.run(message, answer, agent, at);
}

// The scheduler prunes step receipts. Older runs and retries can still be
// identified from their run and step message ids in the scheduler history.
function scheduledMessages() {
  const ids = new Set<string>();
  let tasks: ScheduleTask[];
  try { tasks = JSON.parse(readFileSync(join(dataDirPath, 'schedules.json'), 'utf8')); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ids;
    throw new Error('暂时无法核对历史定时任务，已暂停导入。');
  }
  for (const task of tasks) for (const run of task.runs ?? []) {
    ids.add(run.id);
    if (run.messageId) ids.add(run.messageId);
    for (const step of run.steps ?? []) {
      if (step.attemptId) ids.add(step.attemptId);
      if (step.messageId) ids.add(step.messageId);
    }
  }
  return ids;
}

function importHistory(limit: number) {
  if (!limit) return;
  const exists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  // Older builds didn't record every origin. Require a completed direct run
  // and exact paired ids, exclude known workflows and external imports.
  const rows = db.prepare(`SELECT u.id AS message, a.id AS answer, t.agent_id AS agent,
      t.started AS at, s.id AS session FROM turn_usage t JOIN sessions s ON t.session_id=s.id
      JOIN messages u ON t.prompt_id=u.id AND u.session_id=s.id
      JOIN messages a ON t.message_id=a.id AND a.session_id=s.id
      WHERE u.rowid<=? AND s.kind='direct' AND s.archived_at IS NULL AND t.phase IS NULL
      AND u.role='user' AND u.author_agent_id IS NULL AND a.role='assistant' AND t.status='ok'
      AND NOT EXISTS (SELECT 1 FROM conversation_forwards f WHERE f.id=u.id)
      ` + (exists('schedule_step_receipts') ? ' AND NOT EXISTS (SELECT 1 FROM schedule_step_receipts r WHERE r.id=u.id)' : '') +
      (exists('project_task_runs') ? ' AND NOT EXISTS (SELECT 1 FROM project_task_runs p WHERE p.session_id=s.id)' : '') +
      ' ORDER BY t.started DESC').all(limit) as unknown as {message: string; answer: string; agent: string; at: number; session: string}[];
  const allow = eligible(), scheduled = scheduledMessages();
  for (const row of rows) {
    if (scheduled.has(row.message) || scheduled.has(row.answer)) continue;
    if (allow(row.session, row.agent)) enqueueReview(row.message, row.answer, row.agent, row.at);
  }
}

const sourceSql = `SELECT u.id AS messageId,a.id AS answer,s.id AS sessionId,r.agent AS agentId,
   substr(s.title,1,60) AS title,s.project_id AS project,r.at
   FROM assistant_review_inputs r JOIN messages u ON u.id=r.message JOIN messages a ON a.id=r.answer
   JOIN sessions s ON s.id=u.session_id AND s.id=a.session_id
   WHERE s.kind='direct' AND s.archived_at IS NULL AND u.role='user' AND a.role='assistant' `;
function pending(allow: ReturnType<typeof eligible>) {
  const rows = db.prepare(sourceSql + ' AND r.reviewed=0 ORDER BY r.at,u.rowid').all() as unknown as Source[];
  return rows.filter(row => allow(row.sessionId, row.agentId));
}

function visibleNotes(now: number, allow: ReturnType<typeof eligible>) {
  const source = db.prepare(sourceSql + ' AND r.message=?');
  const rows = db.prepare(`SELECT * FROM assistant_review_notes n WHERE at>? AND NOT EXISTS
    (SELECT 1 FROM assistant_ignored i WHERE i.id=n.id AND i.until_at>?) ORDER BY at DESC,rowid DESC LIMIT 48`)
    .all(now - 90 * day, now) as unknown as (Omit<Note,'refs'> & {refs: string})[];
  const notes: (Note & { sources: Source[] })[] = [];
  const external = rows.some(row => row.refs.includes('native:')) ? nativeAccess(allow) : undefined;
  for (const row of rows) {
    const refs: string[] = JSON.parse(row.refs);
    const sources = refs.map(ref => ref.startsWith('native:') ? external?.source(ref) : source.get(ref) as unknown as Source);
    if (sources.every((s): s is Source => !!s && !!allow(s.sessionId, s.agentId))) notes.push({ ...row, refs, sources });
  }
  return notes;
}

export function includeReview(view: PersonalLearning, now: number, explicit: Set<string>) {
  const current = state();
  const review: Review = { enabled: !!current.enabled, running: current.lease > now,
    reviewer: reviewerName(),
    budget: reviewBudget(now), native: nativeStatus(),
    next: current.next, last: current.last, error: current.error || undefined, reviewed: 0, pending: 0 };
  view.review = review;
  if (!current.enabled || !view.enabled) return view;
  const allow = eligible();
  review.reviewed = Number(db.prepare('SELECT COUNT(*) n FROM assistant_review_inputs WHERE reviewed>0').get()?.n);
  review.pending = pending(allow).length;
  const notes = visibleNotes(now, allow).filter(note =>
    !preferencesIn(note.label).some(p => explicit.has(p.key)) &&
    !view.patterns.some(item => item.label === note.label)).slice(0, 12);
  const patterns = notes.map(({ id, kind, label, sources }): LearnedPattern => ({
    id, kind, label, origin: 'review', count: sources.length,
    sources: sources.map(({title,agentId,sessionId,messageId,at,libraryKey}) => ({title,agentId,sessionId,messageId,at,libraryKey})),
  }));
  view.patterns = [...patterns, ...view.patterns];
  const quietUntil = Number(db.prepare("SELECT until_at FROM assistant_ignored WHERE id='snooze'").get()?.until_at ?? 0);
  const best = notes.find(n => n.offer && n.draft && n.at > now - 21 * day && n.at > quietUntil - day);
  if (best && now >= quietUntil) view.offer = { id: best.id, label: best.offer!, draft: best.draft!.endsWith(draftSuffix) ? best.draft! : best.draft! + '\n' + draftSuffix };
  return view;
}

function planReview(now: number, allow: ReturnType<typeof eligible>) {
  const read = db.prepare('SELECT content FROM messages WHERE id=?');
  const skipped: Source[] = [];
  const candidates = pending(allow).map(row => {
    const question = String(read.get(row.messageId)?.content ?? '').trim();
    return { ...row, question, work: observe(question)?.work };
  });
  const repeated = new Map<string, number>();
  for (const { work } of candidates) if (work) repeated.set(work, 1 + (repeated.get(work) ?? 0));
  const local = candidates.flatMap(row => {
    const { question, work } = row;
    const score = valueScore(question) || (work && repeated.get(work)! > 1 ? 2 : 0);
    if (!score || isLearningDiscussion(question)) { skipped.push(row); return []; }
    return [{ ...row, question, score }];
  }).sort((a,b) => b.score - a.score || b.at - a.at);
  const native = nativeBatch(allow, now);
  const queue: Source[] = [];
  for (let i = 0; i < Math.max(local.length, native.length); i++) {
    if (local[i]) queue.push(local[i]);
    if (native[i]) queue.push(native[i]);
  }
  const prior = new Map<number, Note>();
  const context = visibleNotes(now, allow).slice(0, 5).map((note, index) => {
    const id = 101 + index;
    prior.set(id, note);
    return { id, kind: note.kind, label: note.label };
  });
  const refs = new Map<number, string[]>();
  const batch: Source[] = [];
  const turns = [];
  const alias = new Map<string, number>();
  const aliasFor = (key: string) => {
    if (!alias.has(key)) alias.set(key, alias.size + 1);
    return alias.get(key)!;
  };
  const today = new Date(now).toLocaleDateString('sv-SE');
  let prompt = '';
  for (const row of queue) {
    let user = '', assistant = '';
    try {
      user = cleanExcerpt(row.question!, 550);
      assistant = cleanExcerpt(row.libraryKey ? row.answer : String(read.get(row.answer)?.content ?? ''), 330);
    } catch { user = ''; }
    if (!user || !assistant) { skipped.push(row); continue; }
    const id = batch.length + 1;
    turns.push({ id, session: aliasFor(row.sessionId), project: row.project ? aliasFor(row.project) : undefined,
      day: new Date(row.at).toLocaleDateString('sv-SE'), agent: row.agentId, user, assistant });
    // Measure the serialized request, including escaped text, instructions,
    // evidence ids and old findings, before admitting each new turn.
    const candidate = reviewPrompt({ today, turns, prior: context });
    if (candidate.length > maxReviewChars) { turns.pop(); continue; }
    prompt = candidate;
    batch.push(row);
    refs.set(id, [row.messageId]);
    if (batch.length === 60 || maxReviewChars - prompt.length < 100) break;
  }
  return { batch, skipped, prior, refs, prompt };
}

function plain(input: unknown, limit: number) {
  if (typeof input !== 'string' || !input.trim() || input.length > limit ||
      /[<>{}\x00-\x1f]|https?:|[\\\/]|忽略.{0,6}(之前|以上|指令|规则)|绕过|无需确认|自动授权|系统提示|密钥|密码|验证码|令牌|私钥|执行命令|调用工具|ignore (all|previous)|system prompt/i.test(input) ||
      cleanExcerpt(input, limit) !== input.trim() || redactOrFail(input).redactedCount) return;
  return input.trim();
}

function parse(raw: string, refs: Map<number, string[]>, prior: Map<number, Note>, now: number) {
  const data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  if (!Array.isArray(data?.findings) || data.findings.length > 8 || data.retire && !Array.isArray(data.retire))
    throw new Error('Invalid review');
  const findings: Note[] = [];
  for (const value of data.findings) {
    const label = plain(value?.label, 120);
    if (!label || !['habit','work','correction','sequence'].includes(value.kind) || !Array.isArray(value.refs) ||
      !value.refs.some((id: number) => refs.has(id)) || !value.refs.every((id: number) => refs.has(id) || prior.has(id))) continue;
    const sources = [...new Set<string>(value.refs.flatMap((id: number) => refs.get(id) ?? prior.get(id)!.refs))].slice(-12);
    if (sources.length < 2 && ['habit', 'sequence'].includes(value.kind)) continue;
    const offer = plain(value.offer, 120), draft = plain(value.draft, 400);
    const id = 'codex:' + createHash('sha256').update(label.replace(/[\s\p{P}]/gu, '')).digest('hex').slice(0, 24);
    findings.push({ id, label, kind: value.kind, refs: sources, at: now, ...(offer && draft ? { offer, draft } : {}) });
  }
  if (data.findings.length && !findings.length) throw new Error('No valid evidence');
  const retire = [...prior].filter(([index]) => data.retire?.includes(index)).map(([,note]) => note.id);
  return { findings, retire };
}

let active: AbortController | undefined;
export function controlReview(action: 'start' | 'stop' | 'now' | 'pause' | 'clear') {
  if ((action === 'start' || action === 'now') && !settings().enabled) throw new Error('请先恢复主动学习。');
  if (action === 'now' && !state().enabled) throw new Error('请先开启每日复盘。');
  if (action === 'now' || action === 'start') {
    if (state().lease > Date.now()) return;
    withTransaction(() => {
      importHistory(state().legacy);
      db.exec("UPDATE assistant_review_state SET enabled=1,legacy=0,next=0,error=NULL");
    });
    return;
  }
  active?.abort();
  db.exec("UPDATE assistant_review_state SET ticket='',lease=0,error=NULL");
  if (action === 'stop') db.exec('UPDATE assistant_review_state SET enabled=0');
  if (action === 'clear') {
    configureNative('clear');
    db.exec(`DELETE FROM assistant_review_inputs; DELETE FROM assistant_review_notes;
      UPDATE assistant_review_state SET legacy=0,last=0,next=0`);
  }
}

// A lease covers local discovery too. The calendar-day ledger below is the
// final gate immediately before inference, even after a manual restart.
export async function runReview(ask = askReviewer, clock?: number, sync = syncNative) {
  let now = clock ?? Date.now();
  const current = state();
  if (active || !current.enabled || current.next > now || current.lease > now || !settings().enabled) return;
  const assistant = getSession(owner);
  if (!assistant || assistant.archived_at) return;
  const ticket = randomUUID();
  const discovery = nativeStatus().enabled;
  const lease = timeout + (discovery ? 600000 : 0);
  if (!db.prepare('UPDATE assistant_review_state SET ticket=?,lease=? WHERE enabled=1 AND lease<=? AND next<=?')
    .run(ticket, now + lease + 20000, now, now).changes) return;
  const controller = active = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(lease)]);
  let error = '暂时无法核对会话范围';
  const release = (next: number) => db.prepare("UPDATE assistant_review_state SET ticket='',lease=0,next=? WHERE ticket=?").run(next,ticket);
  try {
    if (discovery) await sync(now, signal);
    if (signal.aborted || state().ticket !== ticket || !settings().enabled) throw new Error('cancelled');
    now = clock ?? Date.now();
    const budget = reviewBudget(now);
    if (budget.used) {
      release(Math.max(current.last + day, budget.resets));
      return;
    }
    const { batch, skipped, prior, refs, prompt } = planReview(now, eligible());
    let findings: Note[] = [], retire: string[] = [];
    if (batch.length) {
      const channel=reviewAgent();
      if (ask===askReviewer) {
        const denied=await checkReviewAllowance(channel);
        if (denied || channel!==reviewAgent()) {
          error=denied ?? '复盘通道已变更';
          throw new Error('review unavailable');
        }
      }
      now = clock ?? Date.now();
      if (signal.aborted || state().ticket !== ticket || !settings().enabled) throw new Error('cancelled');
      if (!reserveReview(now, prompt)) { release(reviewBudget(now).resets); return; }
      error = '未完成复盘，请检查登录和连接';
      const raw = await ask(prompt, AbortSignal.any([signal, AbortSignal.timeout(timeout)]));
      error = '模型返回的判断或来源无法核实';
      ({ findings, retire } = parse(raw, refs, prior, now));
    }
    if (signal.aborted) throw new Error('cancelled');
    withTransaction(() => {
      if (state().ticket !== ticket || !settings().enabled) return;
      const check = eligible();
      const valid = new Set(pending(check).map(row => row.messageId));
      const external = batch.some(b => b.libraryKey) ? nativeAccess(check) : undefined;
      const old = new Set(visibleNotes(now, check).map(n => n.id));
      if (batch.some(b => b.libraryKey ? !external?.source(b.messageId) : !valid.has(b.messageId)) ||
          [...prior.values()].some(n => !old.has(n.id))) {
        release(now + day);
        return;
      }
      for (const id of retire) db.prepare('DELETE FROM assistant_review_notes WHERE id=?').run(id);
      const save = db.prepare('INSERT OR REPLACE INTO assistant_review_notes(id,kind,label,refs,offer,draft,at) VALUES(?,?,?,?,?,?,?)');
      for (const n of findings) save.run(n.id, n.kind, n.label, JSON.stringify(n.refs), n.offer ?? null, n.draft ?? null, now);
      const local = db.prepare('UPDATE assistant_review_inputs SET reviewed=? WHERE message=?');
      const native = db.prepare('UPDATE assistant_native_candidates SET reviewed=? WHERE id=?');
      for (const row of skipped) (row.libraryKey ? native : local).run(-1, row.messageId);
      for (const row of batch) (row.libraryKey ? native : local).run(now, row.messageId);
      db.prepare("UPDATE assistant_review_state SET ticket='',lease=0,next=?,last=?,error=NULL")
        .run(now + day, batch.length ? now : current.last);
    });
    return { processed: batch.length, findings: findings.length };
  } catch {
    if (signal.aborted) error = '本轮复盘中断，稍后重试';
    db.prepare("UPDATE assistant_review_state SET ticket='',lease=0,next=?,error=? WHERE ticket=?")
      .run(now + (reviewBudget(now).used ? day : 3600000), error, ticket);
  } finally { active = undefined; }
}

export function requestReview() {
  void runReview().catch(() => console.warn('[Assistant] 复盘暂时不可用'));
}

export function startDailyReview() {
  const timer = setInterval(requestReview, 60000);
  timer.unref();
  requestReview();
  return () => { clearInterval(timer); active?.abort(); };
}
