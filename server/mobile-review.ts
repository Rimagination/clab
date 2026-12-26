import { randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.js';
import type { MobileInbox, MobileTask, MobileWork } from '../shared/mobile-review.js';
import { CLI_PERMISSION_OPTIONS } from '../shared/permissions.js';
import type { RemoteWorkspaceGrant } from '../shared/remote-chat.js';
import { compareTurnFiles } from '../shared/turn-review-diff.js';
import { listPendingPermissionMeta } from './agents/permissionMeta.js';
import { recordAssistantAnswer } from './assistant-attention.js';
import db, { getLatestSessionRun, getLatestUserMessageId, getMessage, getSession } from './db.js';
import { connectProjectAttention, connectProjectTask } from './project-task-runs.js';
import { listResearchAttention } from './research-queue.js';
import { isSessionWorkActive, runHub } from './run-hub.js';
import { readTurnChange, turnFiles } from './turn-files.js';
import { notices } from './workbench.js';

const valid = (s: unknown): s is string => typeof s === 'string' && /^[\w-]{1,120}$/.test(s);
const pending = () => listResearchAttention().filter(item => !item.decision.answer);
// Match the desktop inbox key. Review state belongs to a single occurrence on this host.
const noticeKey = (item: {kind:string; sessionId:string; id:string}) =>
  JSON.stringify([item.kind, '', item.sessionId, item.id]);

function work(): MobileWork[] {
  const hidden = db.prepare('SELECT 1 FROM inbox_history WHERE id=?');
  return notices().filter(item => !item.resolved && !hidden.get(noticeKey(item))).map(item => {
    const session = getSession(item.sessionId);
    const failure = item.kind === 'failed' || item.kind === 'interrupted';
    const retry = failure && session?.kind === 'direct' && session.scenario_id !== 'image' &&
      !session.paused_message_id && !!session.agent_id && getLatestSessionRun(item.sessionId)?.agent_id === session.agent_id &&
      !db.prepare('SELECT 1 FROM project_task_runs WHERE session_id=?').get(item.sessionId);
    const { kind, id, sessionId, at } = item;
    return { kind, id, sessionId, at, title: item.title.slice(0, 180), detail: item.detail?.slice(0, 2000), retry };
  });
}

function permissions() {
  const active = new Set(runHub.activeRuns().map(run => run.sessionId));
  return listPendingPermissionMeta().flatMap(meta => {
    const session = getSession(meta.sessionId);
    if (!session || session.archived_at || !active.has(meta.sessionId)) return [];
    const { requestId, agentId, sessionId, toolName, inputSummary } = meta;
    return [{ requestId, agentId, sessionId, toolName, inputSummary, sessionTitle: session.title.slice(0, 180),
      options: (meta.options ?? CLI_PERMISSION_OPTIONS).filter(o => o.kind === 'allow_once' || o.kind === 'reject_once') }];
  });
}

function inbox(): MobileInbox {
  const research = pending();
  const workItems = work();
  const approvals = permissions();
  const projectTasks = connectProjectAttention().flatMap(id => {
    const task = connectProjectTask(id);
    if (!task || (task.run.sessionId && getSession(task.run.sessionId)?.archived_at)) return [];
    return [{ id: task.id, title: task.title, projectName: task.projectName, status: task.run.status }];
  });
  return { work: workItems, permissions: approvals, research, projectTasks,
    count: workItems.length + approvals.length + research.length + projectTasks.length };
}

// Results remain accessible after acceptance without reviving a resolved inbox item.
function reports() {
  const rows = db.prepare(`SELECT r.task_id FROM project_task_runs r
    JOIN sessions s ON s.id=r.session_id AND s.archived_at IS NULL
    WHERE r.rowid=(SELECT max(other.rowid) FROM project_task_runs other WHERE other.task_id=r.task_id)
    ORDER BY r.rowid DESC LIMIT 30`).all();
  return { items: rows.flatMap(row => {
    const task = connectProjectTask(String(row.task_id));
    if (!task?.run.sessionId || getSession(task.run.sessionId)?.archived_at) return [];
    const { id, title, projectName } = task;
    return [{ id, title, projectName, status: task.run.status }];
  }) };
}

// Never accept a path or an arbitrary change id. A chat pairing sees only the
// relative change list. Snapshot text additionally requires this exact workspace grant.
function reviewTask(id: string, grant?: RemoteWorkspaceGrant): MobileTask | undefined {
  const item = valid(id) && connectProjectTask(id);
  if (!item) return;
  const row = db.prepare('SELECT session_id, run_id, result, workspace FROM project_task_runs WHERE id=? AND task_id=?')
    .get(item.run.id, id) as { session_id: string; run_id: string; result?: string; workspace?: string } | undefined;
  if (!row?.session_id) return item;
  const session = getSession(row.session_id);
  if (!session || session.archived_at || row.session_id !== item.run.sessionId) return;
  if (!row.run_id || item.run.status === 'running') return item;
  const files = turnFiles(row.session_id, row.run_id);
  const allowed = grant?.sessionId === session.id && grant.root === row.workspace &&
    grant.root === files.root && grant.root === session.cwd;
  const result = row.result || item.run.result;
  let remaining = 12000;
  let previewBudget = 24000;
  const changes = files.changes.slice(0, 40).map(change => {
    let diff: string | undefined, preview: string | undefined;
    if (allowed && (remaining > 0 || previewBudget > 0) && !change.revertedAt) {
      const data = readTurnChange(session.id, change.id);
      if (data && remaining > 0) {
        const lines = compareTurnFiles(data.before, data.after).rows.filter(r => r.changed).flatMap(r =>
          [r.before && '- ' + r.before.text, r.after && '+ ' + r.after.text].filter(Boolean)).join('\n');
        const size = Math.min(remaining, 3500);
        diff = lines.slice(0, size) + (lines.length > size ? '\n…' : '');
        remaining -= diff.length;
      }
      // Stored text only. No path supplied by the device, disk read or HTML renderer.
      if (data?.after && previewBudget > 0 && /\.(md|txt|csv|tsv|rst|markdown)$/i.test(change.path)) {
        const size = Math.min(previewBudget, 8000);
        preview = data.after.slice(0, size) + (data.after.length > size ? '\n…' : '');
        previewBudget -= preview.length;
      }
    }
    return { path: change.path.slice(0, 360), kind: change.kind, reverted: !!change.revertedAt, diff, preview };
  });
  return { ...item, run: { ...item.run, result: result?.slice(0, 6000) ?? null }, changes, resultTruncated: (result?.length ?? 0) > 6000 };
}

type Plan = { path: string; body: object; finish?: () => void };
function resolve(input: Record<string, unknown>): Plan | undefined {
  const { action, sessionId: id, text } = input;
  const answer = typeof text === 'string' && text.length <= 1000 ? text.trim() : '';
  if (action === 'project-task-continue' || action === 'project-task-accept') {
    const task = valid(input.taskId) && reviewTask(input.taskId);
    if (!task || !valid(task.run.id) || input.runId !== task.run.id) return;
    if (action === 'project-task-accept' && task.run.status === 'review') {
      return { path: '/api/tasks/' + task.id + '/runs/' + task.run.id + '/accept', body: {} };
    }
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    if (action !== 'project-task-continue' || note.length > 6000 ||
        !(task.run.status === 'failed' || task.run.status === 'review' && note)) return;
    return { path: '/api/tasks/' + task.id + '/run', body: { note, expectedRunId: task.run.id } };
  }
  if (!valid(id)) return;
  const session = getSession(id);
  if (!session || session.archived_at) return;
  if (action === 'answer-permission') {
    const item = permissions().find(row => row.sessionId === id && row.requestId === input.requestId);
    const option = item?.options.find(o => o.id === input.optionId);
    if (!item || !option) return;
    return { path: '/api/permission-response', body: {
      requestId: item.requestId, optionId: option.id, behavior: option.kind === 'allow_once' ? 'allow' : 'deny',
    } };
  }
  if (action === 'answer-attention' && answer) {
    const item = pending().find(row => row.sessionId === id && row.decision.id === input.decisionId);
    if (!item || !valid(item.taskId) || !valid(item.decision.id)) return;
    if (item.source === 'assistant' && id === ASSISTANT_SESSION_ID) {
      if (isSessionWorkActive(id)) return;
      const clientMessageId = randomUUID();
      const message = '请按我的答复继续原任务。待办问题仅供定位。\n' + JSON.stringify({ 问题: item.decision.question, 我的答复: answer });
      return { path: '/api/chat', body: { sessionId: id, message, clientMessageId }, finish: () => {
        const saved = getMessage(clientMessageId);
        if (saved?.session_id === id && saved.content === message) recordAssistantAnswer(item.decision.id, answer);
      } };
    }
    if (item.chapterId && !valid(item.chapterId)) return;
    const target = item.chapterId ? '/book/' + item.chapterId : '/task/' + item.taskId;
    return { path: '/api/research/' + id + target + '/decision/' + item.decision.id, body: { text: answer } };
  }
  const item = work().find(row => row.sessionId === id && row.id === input.id);
  if (!item || !valid(item.id)) return;
  if (action === 'answer-question' && answer && item.kind === 'question') {
    return { path: '/api/workbench/questions/' + item.id, body: { sessionId: id, text: answer } };
  }
  if (item.kind !== 'failed' && item.kind !== 'interrupted') return;
  if (action === 'review-failure') return { path: '/api/workbench/review/' + item.id, body: { sessionId: id } };
  if (action === 'retry-failure' && item.retry && !isSessionWorkActive(id)) {
    const messageId = getLatestUserMessageId(id);
    const message = messageId && getMessage(messageId);
    if (!message || message.session_id !== id || message.role !== 'user' || !message.content) return;
    return { path: '/api/chat', body: { sessionId: id, message: message.content, resumeChoice: 'fresh' } };
  }
}

function noticeHistory() {
  const rows = new Map<string, {key:string; title:string; at:number; ignored:boolean}>();
  const saved = db.prepare('SELECT id, state, title, at FROM inbox_history WHERE state IN (\'handled\',\'ignored\')').all() as
    { id:string; state:string; title:string; at:number }[];
  for (const record of saved) {
    let parts;
    try { parts = JSON.parse(record.id); } catch { continue; }
    if (!Array.isArray(parts) || parts.length !== 4 || parts[1] !== '' ||
        !['question','failed','interrupted','queue'].includes(parts[0]) || !getSession(parts[2])) continue;
    rows.set(record.id, { key:record.id, title:record.title, at:record.at, ignored:record.state === 'ignored' });
  }
  const deleted = db.prepare("SELECT 1 FROM inbox_history WHERE id=? AND state='deleted'");
  for (const row of notices()) {
    const key = noticeKey(row);
    if (row.resolved && !rows.has(key) && !deleted.get(key)) {
      rows.set(key, { key, title: row.title.slice(0,180), at: Date.parse(row.at ?? '') || 0, ignored:false });
    }
  }
  return [...rows.values()].sort((a,b) => b.at - a.at).slice(0,100);
}

function updateNotice(input: Record<string, unknown>) {
  if (input.action === 'ignore-notice') {
    const item = work().find(row => row.id === input.id && row.sessionId === input.sessionId);
    if (!item) return false;
    db.prepare("INSERT OR IGNORE INTO inbox_history(id,state,title,at) VALUES(?,'ignored',?,?)")
      .run(noticeKey(item), item.title, Date.now());
    return true;
  }
  const keys = input.keys;
  if (!Array.isArray(keys) || !keys.length || keys.length > 100) return false;
  const history = noticeHistory();
  if (!keys.every(key => history.some(row => row.key === key))) return false;
  if (input.action === 'restore-notice' && keys.length === 1) {
    return !!db.prepare("DELETE FROM inbox_history WHERE id=? AND state='ignored'").run(keys[0]).changes;
  }
  if (input.action !== 'delete-notices') return false;
  db.prepare(`INSERT OR REPLACE INTO inbox_history(id,state,title,at)
    SELECT value,'deleted',NULL,0 FROM json_each(?)`).run(JSON.stringify(keys));
  return true;
}

export const mobileReview = { inbox, task: reviewTask, resolve, work, reports, noticeHistory, updateNotice };

