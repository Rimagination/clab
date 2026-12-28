import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import db, { getMessage, getSession, type DbSession } from './db.js';
import { activeBlueprint, groupModelSettings } from './team-blueprints.js';
import { getRawCredential } from './agent-credentials.js';
import { boundProvider, fallbackProvider } from './shared-providers.js';
import { resolveStoredModelForAgent } from './model-routing.js';
import type { TeamTask } from './team-plan.js';
import type { Delivery } from './team-review.js';
import type { WorktreeBatch } from './worktree.js';
import type { TeamRecoveryView } from '../shared/team-recovery.js';

// Only a group's latest unfinished plan is resumable. Reuse the original message
// and round IDs so child tasks, their receipts and the budget have one owner.
db.exec(`CREATE TABLE IF NOT EXISTS team_continuations (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  origin TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  ticket TEXT NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL
)`);

type Stage = 'running' | 'answered' | 'done' | 'revise';
interface Item {
  agent: string;
  stage: Stage;
  message?: string;
  checksum?: string;
  grade?: Delivery['grade'];
  revised?: boolean;
}
interface RequestOptions {
  permissionMode?: string | null;
  deadline?: number;
  model?: string;
  cwd?: string;
  reasoningEffort?: string;
  scenarioId?: string;
  controllerAgentId?: string;
  worktree?: boolean;
  reviewWorktrees?: boolean;
  teamCheck?: import('./team-checks.js').TeamCheckScope;
  knowledgePicks?: string[];
}
interface State {
  origin: string;
  round: string;
  mode: 'leader' | 'supervisor';
  signature: string;
  options: RequestOptions;
  workers: string[];
  reviewer?: string;
  lead?: string;
  slots: string[];
  tasks: TeamTask[];
  items: Record<string, Item>;
  summary?: boolean;
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function signature(session: DbSession, origin: string, options: RequestOptions) {
  const members: string[] = JSON.parse(session.agent_ids || '[]');
  const { defaults, efforts } = groupModelSettings(session.id, members);
  const dir = options.cwd || session.cwd || process.cwd();
  const messages = db.prepare(`SELECT id,role,content,author_agent_id FROM messages WHERE session_id=?
    AND rowid<=(SELECT rowid FROM messages WHERE id=?) ORDER BY rowid`).iterate(session.id, origin);
  const transcript = createHash('sha256');
  for (const row of messages) transcript.update(JSON.stringify(row));
  const accounts = members.map(id => {
    const provider = boundProvider(id) ?? fallbackProvider(id);
    return [id, getRawCredential(id), provider && [provider.id,provider.baseUrl,provider.key,provider.model],
      resolveStoredModelForAgent(id, defaults[id] || options.model || session.model)];
  });
  return hash([transcript.digest('hex'), members, session.group_reply_owner, session.orchestration,
    ...(session.group_auto_review ? ['require-auto-review'] : []),
    session.permission_mode, session.project_id, session.cwd, realpathSync.native(dir), session.model,
    session.reasoning_effort,session.scenario_id,session.system_prompt,defaults,
    ...(Object.keys(efforts).length ? [efforts] : []), activeBlueprint(session.id),accounts]);
}

function checkAnswer(session: string, item: Item) {
  if (!item.message) return;
  const answer = getMessage(item.message);
  if (!answer || answer.session_id !== session || answer.author_agent_id !== item.agent ||
      answer.role !== 'assistant' || hash(answer.content) !== item.checksum) throw Error('原交付发生变化，请重新核对分工。');
  return answer;
}

export function teamRecovery(sessionId: string) {
  const row = db.prepare(`SELECT ticket,state FROM team_continuations WHERE session_id=? AND
    origin=(SELECT id FROM messages WHERE session_id=? AND role='user' ORDER BY rowid DESC LIMIT 1)`)
    .get(sessionId, sessionId) as {ticket:string; state:string} | undefined;
  if (!row) return;
  const session = getSession(sessionId);
  if (!session || session.kind !== 'group' || session.archived_at) return;
  const state = JSON.parse(row.state) as State;
  const items = Object.values(state.items);
  let issue: string | undefined;
  try {
    if (state.signature !== signature(session, state.origin, state.options)) issue = '群成员、执行设置或原消息已变化，不能沿用这次分工。';
    if (state.options.deadline && state.options.deadline <= Date.now()) issue = '原分工的运行时限已到，请重新发起任务。';
    if (items.some(item => item.stage === 'revise' && item.revised))
      issue = '返工后仍未通过验收，请先核对交付和复验意见。';
    for (const item of items) checkAnswer(sessionId, item);
  } catch { issue = '无法核对原目录或已保存的交付，暂不能继续。'; }
  const view: TeamRecoveryView = {
    ticket: row.ticket, total: state.tasks.length, completed: items.filter(item => item.stage === 'done').length,
    awaitingReview: items.filter(item => item.stage === 'answered').length,
    uncertain: state.tasks.filter(t => Object.hasOwn(state.items,t.id) && state.items[t.id].stage === 'running')
      .map(t => t.subtask.slice(0, 100)), issue,
  };
  return { state, view, session };
}

export function claimTeamRecovery(sessionId: string, ticket: string, confirm: boolean) {
  const saved = teamRecovery(sessionId);
  if (!saved || saved.view.ticket !== ticket) throw Error('恢复记录已更新，请刷新后重试。');
  if (saved.view.issue) throw Error(saved.view.issue);
  if (saved.view.uncertain.length && !confirm) throw Error('请先核对结果不明的任务，再确认重试。');
  const next = randomUUID();
  const changed = db.prepare('UPDATE team_continuations SET ticket=? WHERE session_id=? AND ticket=?')
    .run(next, sessionId, ticket).changes;
  if (!changed) throw Error('本轮已在恢复。');
  return { ...saved.state, ticket: next };
}

export function startTeamRecovery(session: DbSession, origin: string, round: string, mode: State['mode'],
  options: RequestOptions, batch: WorktreeBatch | null, prior?: ReturnType<typeof claimTeamRecovery>) {
  const slots = [...(batch?.slots.keys() ?? [])].sort();
  const fingerprint = signature(session, origin, options);
  if (prior && (prior.signature !== fingerprint || hash(slots) !== hash(prior.slots))) {
    throw Error('原任务的设置或工作树已发生变化，未恢复分工。');
  }
  const state: State = prior ?? { origin, round, options, mode, slots, signature: fingerprint, workers: [], tasks: [], items: {} };
  const ticket = prior?.ticket ?? randomUUID();
  let discarded = false;
  const save = () => {
    if (discarded) return;
    const changed = db.prepare('UPDATE team_continuations SET state=?,updated=? WHERE session_id=? AND ticket=?')
      .run(JSON.stringify(state), Date.now(), session.id, ticket).changes;
    if (!changed) throw Error('本轮恢复记录已失效，停止派发。');
  };
  function write(task: TeamTask, value: Item) {
    // Task IDs come from model output and can coincide with Object properties.
    state.items = { ...state.items, [task.id]: value };
    save();
  }
  let completed = false;
  return {
    prior,
    discard() {
      discarded = true;
      db.prepare('DELETE FROM team_continuations WHERE session_id=? AND ticket=?').run(session.id, ticket);
    },
    initialize(tasks: TeamTask[], lead: string, reviewer: string | undefined, workers: string[]) {
      if (discarded) return;
      if (prior) {
        if (prior.lead !== lead || prior.reviewer !== reviewer || hash(prior.workers) !== hash(workers))
          throw Error('原执行成员或验收成员未就绪，暂不能继续。');
        return;
      }
      Object.assign(state, { tasks, lead, reviewer, workers });
      db.prepare('INSERT OR REPLACE INTO team_continuations(session_id,origin,ticket,state,updated) VALUES(?,?,?,?,?)')
        .run(session.id, origin, ticket, JSON.stringify(state), Date.now());
    },
    item(task: TeamTask) {
      return Object.hasOwn(state.items,task.id) ? state.items[task.id] : undefined;
    },
    restore(task: TeamTask, item: Item): Delivery {
      const answer = checkAnswer(session.id, item);
      if (!answer) throw Error('未找到原交付，已停止恢复。');
      return { task, agent:item.agent, grade:item.grade, answer:{status:'ok',text:answer.content,messageId:answer.id} };
    },
    begin(task: TeamTask, agent: string) {
      write(task, { agent, stage:'running' });
    },
    record(d: Delivery, stage: 'answered' | 'done' | 'revise', revised = false) {
      const msg = d.answer.messageId && getMessage(d.answer.messageId);
      if (!msg || msg.session_id !== session.id || msg.author_agent_id !== d.agent || !msg.content.trim())
        throw Error('成员交付没有可靠保存，已暂停后续分工。');
      write(d.task, { agent:d.agent, stage, message:msg.id, checksum:hash(msg.content), grade:d.grade, revised });
    },
    summaryPending() { state.summary = false; save(); },
    summarized() { state.summary = true; save(); },
    completed() { completed = true; },
    finish() {
      if (completed) db.prepare('DELETE FROM team_continuations WHERE session_id=? AND ticket=?').run(session.id, ticket);
    },
  };
}
export type TeamRecovery = ReturnType<typeof startTeamRecovery>;
