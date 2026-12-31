import { createHash } from 'node:crypto';
import { splitChatAttachments } from '../../shared/pasted-image.js';
import { isLearningDiscussion, type LearnedPattern, type PersonalLearning } from '../../shared/personal-agent.js';
import { eligible, settings } from './learning-access.js';
import { observePlan } from './plans.js';
import { controlReview, enqueueReview, includeReview, requestReview } from './review.js';
import { configureNative } from './review-native.js';
import { reviewBudget } from './review-budget.js';
import db, { withTransaction } from '../db.js';
import { redactOrFail } from '../kb/redact.js';
import { confirmedPreferences, saveLearningCorrection } from '../assistant-memory.js';
import { draftSuffix, isCommunication, observe, preferencesIn, type Preference } from './observations.js';

const day = 86400000;
db.exec('CREATE TABLE IF NOT EXISTS assistant_forgotten (id TEXT PRIMARY KEY, at INTEGER NOT NULL);' +
  'CREATE TABLE IF NOT EXISTS assistant_observations (' +
  'message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, agent TEXT NOT NULL, at INTEGER NOT NULL, signals TEXT NOT NULL);' +
  'CREATE INDEX IF NOT EXISTS assistant_observed_at ON assistant_observations(at);');

// Record the pair even when no local rule recognizes the user's request.
export function observeTurn(session: string, message: string, agent: string, text: string, started: number, answer?: string) {
  try {
    const { enabled, since } = settings();
    if (!enabled || started < since) return;
    const row = db.prepare("SELECT 1 FROM messages m JOIN sessions s ON m.session_id=s.id WHERE m.id=? AND s.id=? " +
      "AND m.role='user' AND m.author_agent_id IS NULL AND s.kind='direct' AND s.archived_at IS NULL").get(message, session);
    if (!row || !eligible()(session, agent)) return;
    if (text.trim().endsWith(draftSuffix) || isLearningDiscussion(text)) return;
    if (answer) {
      try { observePlan(session, message, answer, agent, text, started); }
      catch { /* Optional plan suggestions must never block the reply or learning. */ }
      enqueueReview(message, answer, agent, started);
    }
    if (!observe(text)) return true;
    db.prepare('INSERT OR IGNORE INTO assistant_observations VALUES(?,?,?,?)').run(message, agent, started, '{}');
    db.prepare('DELETE FROM assistant_observations WHERE at<?').run(Date.now() - 90 * day);
    db.prepare('DELETE FROM assistant_forgotten WHERE at<?').run(Date.now() - 90 * day);
    db.prepare('DELETE FROM assistant_ignored WHERE until_at<?').run(Date.now() - 21 * day);
    return true;
  } catch { /* A missing privacy setting or redaction error skips this observation. */ }
}

type Source = LearnedPattern['sources'][number];
type Turn = Source & { at: number; projectId?: string; project?: string; work?: string; avoid?: string; prefs: Preference[] };

function evidence(now: number): Turn[] {
  // Existing installations have topic-based labels in signals. Only re-read
  // enrolled messages, never trust old labels or scan unenrolled chat history.
  const rows = db.prepare('SELECT o.at, o.message AS messageId, o.agent AS agentId, substr(m.content,1,4097) AS content, ' +
    's.id AS sessionId, substr(s.title,1,60) AS title, p.id AS projectId, p.name AS project ' +
    'FROM assistant_observations o JOIN messages m ON m.id=o.message ' +
    'JOIN sessions s ON s.id=m.session_id LEFT JOIN projects p ON p.id=s.project_id ' +
    "WHERE o.at>=? AND s.archived_at IS NULL AND s.kind='direct' AND m.role='user' AND m.author_agent_id IS NULL " +
    'ORDER BY o.at DESC, o.rowid DESC LIMIT 500').all(now - 90 * day) as unknown as (Omit<Turn,'prefs'> & { content: string })[];
  const allow = eligible();
  const turns: Turn[] = [];
  for (const { content, ...row } of rows.reverse()) {
    if (!allow(row.sessionId, row.agentId) || content.length > 4096) continue;
    const signals = observe(splitChatAttachments(content)?.text ?? content);
    if (signals) turns.push({ ...row, ...signals });
  }
  return turns;
}

function repeated(turns: Turn[]) {
  return new Set(turns.map(t => t.sessionId)).size > 1 ||
    new Set(turns.map(t => new Date(t.at).toDateString())).size > 1;
}

// IDs reach notification surfaces. Keep names and even short requests local.
function key(kind: string, ...parts: string[]) {
  return kind + ':' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

function pattern(id: string, kind: LearnedPattern['kind'], label: string, turns: Turn[], before?: Map<Turn, Turn>): LearnedPattern {
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const turn of turns.slice().reverse()) {
    const group = turn.sessionId + ':' + new Date(turn.at).toDateString();
    if (seen.has(group)) continue;
    for (const step of [before?.get(turn), turn]) {
      if (!step) continue;
      const { sessionId, messageId, agentId, title, at } = step;
      sources.push({ sessionId, messageId, agentId, title, at });
    }
    seen.add(group);
    if (seen.size === 3) break;
  }
  const localOnly = kind === 'work' || kind === 'sequence' || !isCommunication(label);
  return { id, kind, label, localOnly, count: turns.length, sources };
}

function infer(turns: Turn[], now: number, explicit: Map<string, string>): PersonalLearning {
  const result: PersonalLearning = { enabled: true, patterns: [] };
  if (!turns.length) return result;
  const ignored = new Set(db.prepare('SELECT id FROM assistant_ignored WHERE until_at>?').all(now).map(row => row.id));
  const forgotten = new Map(db.prepare('SELECT id,at FROM assistant_forgotten').all().map(row => [row.id, Number(row.at)]));
  const habits = new Map<string, Preference & { turns: Turn[] }>();
  const work = new Map<string, Turn[]>();
  const previous = new Map<string, Turn>();
  const before = new Map<Turn, Turn>();
  const workId = (turn: Turn, name: string) => key('work', turn.projectId || '', name);
  const stop = new Map<string, number>();
  const choices = new Map(explicit);
  for (const turn of turns) {
    if (turn.avoid) stop.set(workId(turn, turn.avoid), turn.at);
    for (const pref of turn.prefs) {
      if (explicit.has(pref.key)) continue;
      const id = key('habit', pref.key, pref.label);
      if (turn.at <= (forgotten.get(id) ?? 0)) continue;
      const known = habits.get(pref.key);
      if (known?.label === pref.label) {
        known.turns.push(turn);
        known.correction ||= pref.correction;
      } else if (!known || pref.correction || !known.correction) {
        habits.set(pref.key, { ...pref, turns: [turn] });
      }
    }
  }
  const recent = (a: Turn[], b: Turn[]) => b.at(-1)!.at - a.at(-1)!.at;
  for (const habit of [...habits.values()].sort((a, b) => Number(b.correction) - Number(a.correction) || recent(a.turns, b.turns))) {
    if (!habit.correction && !repeated(habit.turns)) continue;
    const id = key('habit', habit.key, habit.label);
    if (ignored.has(id) || ignored.has('habit:' + habit.key + ':' + habit.label)) continue;
    choices.set(habit.key, habit.label);
    result.patterns.push(pattern(id, habit.correction ? 'correction' : 'habit', habit.label, habit.turns));
  }

  let latest: Turn | undefined;
  for (const turn of turns) {
    if (!turn.work || turn.at < now - 21 * day) continue;
    const id = workId(turn, turn.work);
    const prior = previous.get(turn.sessionId);
    previous.delete(turn.sessionId);
    if (turn.prefs.some(p => choices.has(p.key) && choices.get(p.key) !== p.label)) continue;
    if (ignored.has(id) || ignored.has('work:' + turn.work) || ignored.has('project:' + turn.projectId)
      || turn.at <= Math.max(stop.get(id) ?? 0, forgotten.get(id) ?? 0)) continue;
    latest = turn;
    const matches = work.get(id) ?? [];
    matches.push(turn);
    work.set(id, matches);
    if (prior?.work && prior.work !== turn.work && turn.at - prior.at <= 4 * 3600000) before.set(turn, prior);
    previous.set(turn.sessionId, turn);
  }
  const sequences: { item: LearnedPattern; action: string }[] = [];
  const tasks: { item: LearnedPattern; action: string }[] = [];
  for (const [id, examples] of [...work].sort((a, b) => recent(a[1], b[1]))) {
    if (!repeated(examples)) continue;
    const last = examples.at(-1)!;
    const action = last.work!;
    const project = last.project;
    const scope = project && /^[\p{L}\p{N} _.-]{2,36}$/u.test(project) && !redactOrFail(project).redactedCount
      ? '在「' + project + '」里' : '';
    tasks.push({ item: pattern(id, 'work', scope + action, examples), action });
    if (!latest?.work || latest.projectId !== last.projectId || latest.at < now - 2 * day) continue;
    const from = latest.work;
    const sequence = key('sequence', last.projectId || '', from, action);
    if (ignored.has(sequence) || ignored.has('sequence:' + from + ':' + action)) continue;
    const pairs = examples.filter(t => {
      const prior = before.get(t);
      return prior?.work === from && prior.at > (forgotten.get(sequence) ?? 0);
    });
    if (repeated(pairs)) sequences.push({
      item: pattern(sequence, 'sequence', scope + from + '后通常会' + action, pairs, before), action,
    });
  }
  sequences.sort((a, b) => b.item.count - a.item.count);
  const opportunities = [...sequences, ...tasks].slice(0, 5);
  result.patterns.push(...opportunities.map(o => o.item));
  const best = opportunities.find(o => o.item.kind === 'sequence' || o.item.id === (latest?.work && workId(latest, latest.work)));
  const quietUntil = Number(db.prepare("SELECT until_at FROM assistant_ignored WHERE id='snooze'").get()?.until_at ?? 0);
  if (best && latest && now >= quietUntil && latest.at > quietUntil - day) {
    const { item, action } = best;
    const topic = item.kind === 'sequence' ? item.label : '最近常' + item.label;
    result.offer = { id: item.id, label: '你' + topic + '。需要我帮忙吗？',
      draft: '请帮我' + action + '。' + draftSuffix };
  }
  return result;
}

export function learningSnapshot(now = Date.now()): PersonalLearning {
  const { enabled } = settings();
  if (!enabled) return { enabled, patterns: [] };
  try {
    const explicit = new Map(confirmedPreferences().reverse().flatMap(s => preferencesIn(s).map(p => [p.key, p.label] as const)));
    return includeReview(infer(evidence(now), now, explicit), now, new Set(explicit.keys()));
  } catch { return { enabled, unavailable: true, patterns: [] }; }
}

export function learningContext(request = '') {
  const { patterns } = learningSnapshot();
  // Send only short observations. Never forward excerpts, drafts or metadata.
  const requested = new Set(preferencesIn(request.slice(0, 1500), true).map(p => p.key));
  const habits = patterns.filter(p => !p.origin && !p.localOnly && isCommunication(p.label)
    && !preferencesIn(p.label).some(pref => requested.has(pref.key))).slice(0, 4).map(p => p.label);
  const terms = new Set(Array.from(request.slice(0, 1500).toLowerCase().matchAll(/[a-z0-9]{3,}|(?=(\p{Script=Han}{2}))/gu), m => m[1] || m[0]));
  const observations = patterns.filter(p => p.origin === 'review' && !preferencesIn(p.label).some(pref => requested.has(pref.key))).map(p => {
    const label = p.label.toLowerCase();
    const relevance = [...terms].filter(word => label.includes(word)).length;
    return { label: p.label, relevance };
  }).filter(p => !request || p.relevance).sort((a,b) => b.relevance - a.relevance).slice(0, 2).map(p => p.label);
  return habits.length || observations.length ? { habits, observations } : undefined;
}

export function changeLearning(action: string, id?: string, preference?: unknown, expectedLabel?: string): PersonalLearning {
  const now = Date.now();
  if (action === 'enableNative' || action === 'disableNative') {
    if (action === 'enableNative') {
      if (!learningSnapshot().review?.enabled) throw new Error('请先开启每日复盘。');
      controlReview('pause');
      configureNative('on');
      controlReview('now');
      requestReview();
    } else {
      controlReview('pause');
      configureNative('off');
    }
  } else if (action === 'startReview' || action === 'stopReview' || action === 'reviewNow') {
    if (action === 'reviewNow' && reviewBudget(now).used) return learningSnapshot(now);
    controlReview(action === 'startReview' ? 'start' : action === 'stopReview' ? 'stop' : 'now');
    if (action !== 'stopReview') requestReview();
  } else if (action === 'pause' || action === 'resume') {
    if (action === 'resume' && process.env.CLAB_AUTO_REFLECT === '0') throw new Error('已通过环境设置关闭自动学习。');
    db.prepare('INSERT OR REPLACE INTO assistant_learning VALUES(1,?,?)').run(Number(action === 'resume'), now);
    if (action === 'pause') controlReview('pause');
    else requestReview();
  } else if (action === 'clear') {
    withTransaction(() => {
      controlReview('clear');
      db.exec('DELETE FROM assistant_observations; DELETE FROM assistant_ignored; DELETE FROM assistant_forgotten; DELETE FROM assistant_plans');
      db.prepare('INSERT OR REPLACE INTO assistant_learning VALUES(1,?,?)').run(Number(settings().enabled), now);
    });
  } else if (action === 'forget' || action === 'correct') {
    const item = learningSnapshot(now).patterns.find(p => p.id === id);
    if (!item || (expectedLabel !== undefined && item.label !== expectedLabel))
      throw new Error('这条判断已更新，请刷新后再试。');
    if (action === 'correct') saveLearningCorrection(preference);
    if (item.origin) db.prepare('DELETE FROM assistant_review_notes WHERE id=?').run(item.id);
    else db.prepare('INSERT OR REPLACE INTO assistant_forgotten VALUES(?,?)').run(item.id, now);
  } else if (action === 'dismiss' || action === 'draft') {
    const current = learningSnapshot(now);
    if (!id || !current.patterns.some(p => p.id === id) || action === 'draft' && current.offer?.id !== id)
      throw new Error('这条建议已更新，请刷新后再试。');
    // Dismissals are user feedback. Drafting only quiets offers for a day.
    db.prepare('INSERT OR REPLACE INTO assistant_ignored VALUES(?,?)')
      .run(action === 'draft' ? 'snooze' : id, now + (action === 'draft' ? 1 : 90) * day);
  } else throw new Error('无法识别学习操作。');
  return learningSnapshot(now);
}

export function learningCommand(text: string, replay: boolean) {
  if (/^(?:现在复盘|复盘我的对话|复盘一下最近的对话)$/.test(text)) {
    if (replay) return '重新生成不会重新发起复盘。';
    if (reviewBudget(Date.now()).used) return '今天的复盘次数已用完。明天有值得复盘的内容时再调用模型。';
    const result = changeLearning('reviewNow');
    return result.review?.running ? '正在复盘。可以在「查看全部」里看进度。' : '没有需要复盘的新对话。';
  }
  if (/^(?:暂停|停止|关闭|恢复|开启)主动学习$/.test(text)) {
    if (replay) return '重新生成不会更改学习设置。';
    return changeLearning(/^(?:恢复|开启)/.test(text) ? 'resume' : 'pause').enabled
      ? '已恢复主动学习。' : '已暂停主动学习，已有推断也暂停使用。';
  }
  if (!/^(?:你最近学到了什么|你对我了解多少|你最近了解到什么|你觉得我最近在做什么|你觉得能帮我做什么|你能主动帮我做什么|我的工作习惯)[？?]?$/.test(text)) return;
  const view = learningSnapshot();
  if (!view.enabled) return '主动学习已暂停。';
  if (view.unavailable) return '暂时无法核实哪些会话允许学习，已跳过这次判断。';
  if (!view.patterns.length) return '目前还没有足够的线索。等你在不同会话或不同日子重复某种做法，我再告诉你。';
  return ['目前我有这些判断，随时可以纠正。', ...view.patterns.map(p => p.label + '（' + p.count + ' 次）'),
    view.offer?.label, '在「查看全部」的「主动学习」里可以查看来源，也可以更正、忘记或忽略判断。'].filter(Boolean).join('\n');
}
