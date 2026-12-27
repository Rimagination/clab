import { ASSISTANT_SESSION_ID as owner } from '../../shared/assistant-session.js';
import type { AssistantPolicy, AssistantRoutingView } from '../../shared/assistant-routing.js';
import db, { getSession, withTransaction } from '../db.js';
import { dayBounds } from './review-budget.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS assistant_routing (id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS assistant_calls (
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, started INTEGER NOT NULL, reason TEXT NOT NULL, task TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_calls_day ON assistant_calls(started,agent);
  UPDATE assistant_routing SET config=json_remove(config,'$.permission')
    WHERE json_valid(config) AND json_type(config,'$.permission') IS NOT NULL;
`);

export function currentPolicy(): AssistantPolicy | undefined {
  const row = db.prepare('SELECT config FROM assistant_routing WHERE id=1').get();
  return row ? JSON.parse(String(row.config)) : undefined;
}

export function initialPolicy(fixed: string): AssistantPolicy {
  return {auto:false, agents:fixed ? [fixed] : [], delegate:true,
    allowApi:false, allowUnknown:true, reserve:10, daily:0, limits:{}, reviewAgent:'codex'};
}

export function validatePolicy(value: AssistantPolicy, ids: Set<string>, reviewers: Set<string>): AssistantPolicy {
  const number = (n:number, max = 10000) => Number.isInteger(n) && n >= 0 && n <= max;
  if (!value || !Array.isArray(value.agents) || value.agents.some(id => !ids.has(id)) ||
      [value.auto,value.delegate,value.allowApi,value.allowUnknown].some(v => typeof v !== 'boolean') ||
      !number(value.daily) || !number(value.reserve,100) || !value.limits || typeof value.limits !== 'object' ||
      Array.isArray(value.limits) || Object.entries(value.limits).some(([id,n]) => !ids.has(id) || !number(n)) ||
      !reviewers.has(value.reviewAgent)) throw new Error('请检查成员、复盘通道和每日上限。');
  const {auto,delegate,allowApi,allowUnknown,reserve,daily,reviewAgent} = value;
  const agents = [...new Set(value.agents)];
  if (auto && !agents.length) throw new Error('请至少选择一位可参与自动选择的成员。');
  return {auto,agents,delegate,allowApi,allowUnknown,reserve,daily,reviewAgent,
    limits:Object.fromEntries(Object.entries(value.limits).filter(([,n]) => n>0))};
}

export function savePolicy(value: AssistantPolicy) {
  db.prepare('INSERT OR REPLACE INTO assistant_routing VALUES(1,?)').run(JSON.stringify(value));
}

// A reservation is a Clab invocation, including errors. It intentionally
// survives a deleted chat and is independent of token/billing telemetry.
export function assistantUsage(now = Date.now()) {
  const {start,end}=dayBounds(now);
  const count = db.prepare(`SELECT agent,count(*) n FROM (
    SELECT agent FROM assistant_calls WHERE started>=? AND started<?
    UNION ALL
    SELECT agent_id FROM turn_usage u WHERE session_id=? AND started>=? AND started<?
    AND status NOT IN ('running','skipped') AND NOT EXISTS(SELECT 1 FROM assistant_calls a WHERE a.id=u.id)
  ) GROUP BY agent`).all(start,end,owner,start,end);
  const byAgent = new Map(count.map(row=>[String(row.agent), Number(row.n)]));
  const total = Array.from(byAgent.values()).reduce((n,m)=>n+m,0);
  return { total, byAgent };
}

export function remainingCalls(policy: AssistantPolicy, usage: ReturnType<typeof assistantUsage>, id: string) {
  const cap = policy.limits[id];
  return Math.min(policy.daily ? policy.daily - usage.total : Infinity, cap ? cap - (usage.byAgent.get(id) ?? 0) : Infinity);
}

export function admitCall(id: string, agent: string, reason: string, task = id, now = Date.now()) {
  withTransaction(() => {
    const policy = currentPolicy();
    if (policy && remainingCalls(policy,assistantUsage(now),agent) <= 0)
      throw new Error('助理或该成员的每日调用次数已用完，请在「用量与授权」中查看。');
    db.prepare('INSERT INTO assistant_calls VALUES(?,?,?,?,?)').run(id,agent,now,reason,task);
  });
}

export function recentCalls(): AssistantRoutingView['recent'] {
  const rows = db.prepare(`WITH latest AS (
    SELECT task,max(started) at,count(*) calls FROM assistant_calls GROUP BY task ORDER BY at DESC LIMIT 5
  ) SELECT l.*,group_concat(distinct a.agent) agent,CASE WHEN count(u.tokens)=count(*) THEN sum(u.tokens) END tokens,
    (SELECT reason FROM assistant_calls WHERE task=l.task ORDER BY started,rowid LIMIT 1) reason
    FROM latest l JOIN assistant_calls a ON l.task=a.task LEFT JOIN turn_usage u ON a.id=u.id
    GROUP BY l.task ORDER BY l.at DESC`).all();
  return rows.map(r=>({agent:String(r.agent),at:Number(r.at),task:String(r.task),calls:Number(r.calls),
    reason:String(r.reason),tokens:r.tokens==null?undefined:Number(r.tokens)}));
}

export const fixedAgent = () => getSession(owner)?.agent_id || '';
