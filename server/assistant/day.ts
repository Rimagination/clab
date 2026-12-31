import { createHash } from 'node:crypto';
import type { Express } from 'express';
import type { AssistantTask } from '../../shared/assistant-tasks.js';
import type { AssistantDay, DayEntry } from '../../shared/assistant-day.js';
import { listAssistantAttention } from '../assistant-attention.js';
import { getSession } from '../db.js';
import { localManagement } from '../local-access.js';
import { personalSnapshot } from './personal.js';
import { changeSource, readSources } from './day-sources.js';

export async function assistantDay(tasks: AssistantTask[], now = Date.now()): Promise<AssistantDay> {
  const date = new Date(now);
  const start = date.setHours(0,0,0,0);
  const until = date.setDate(date.getDate()+1);
  const { sources, entries } = await readSources(now,until);
  const used = new Set<string>();
  for (const { decision, sessionId, messageId } of listAssistantAttention()) {
    if (decision.answer) continue;
    entries.push({ kind:'question', title:decision.question, session:sessionId, message:messageId });
    used.add(sessionId);
  }
  for (const task of tasks) {
    if (used.has(task.id)) continue;
    const kind = task.waiting || (['interrupted','failed','unanswered'].includes(task.status) ? 'blocked'
      : task.status === 'finished' && Date.parse(task.resultAt || '') >= start ? 'result' : undefined);
    if (!kind) continue;
    used.add(task.id);
    entries.push({ kind, title:task.title, session:task.id, message:kind === 'result' ? task.resultId : undefined });
  }
  for (const item of personalSnapshot(now).items) {
    if (item.paused || item.target && used.has(item.target) || !item.owner || getSession(item.owner)?.archived_at) continue;
    const kind = item.state === 'approval' || item.state === 'question' || item.state === 'blocked' ? item.state
      : item.due && item.due < until ? 'due' : item.kind === 'todo' && !item.due ? 'todo' : undefined;
    if (!kind) continue;
    entries.push({ kind, title:item.title, at:item.due, session:item.target || item.owner });
  }
  const priority: Record<DayEntry['kind'], number> = {
    approval:0, question:0, blocked:1, calendar:2, due:2, mail:3, document:3, result:4, todo:5,
  };
  entries.sort((a,b) => priority[a.kind]-priority[b.kind] || (a.at ?? 0)-(b.at ?? 0));
  const day = new Date(start).toISOString();
  const revisions = entries.filter(e => e.source).map(e => e.source + '/' + e.revision).sort();
  const stamp = 'day:' + createHash('sha256').update(JSON.stringify([day,...revisions])).digest('hex').slice(0,24);
  return { day, stamp, entries, sources };
}

export function registerAssistantDay(app: Express, tasks: () => AssistantTask[]) {
  const path = '/api/assistant/personal/day';
  app.get(path,localManagement,async (req,res) => {
    try {
      const badge = req.query.badge === '1';
      const day = await assistantDay(badge ? [] : tasks());
      if (badge) return res.json({ stamp:day.entries.some(e => e.source || e.kind === 'due') ? day.stamp : undefined });
      res.json(day);
    }
    catch { res.status(503).json({ error:'暂时无法更新简报。' }); }
  });
  app.post(path,localManagement,async (req,res) => {
    try { await changeSource(req.body ?? {}); res.json({ ok:true }); }
    catch (err) { res.status(400).json({ error:(err as Error).message }); }
  });
}
