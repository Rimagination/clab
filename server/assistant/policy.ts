import { ASSISTANT_SESSION_ID as owner } from '../../shared/assistant-session.js';
import type { AssistantPolicy, AssistantRouteMember, AssistantRoutingView } from '../../shared/assistant-routing.js';
import db, { getSession } from '../db.js';
import { dayBounds } from './review-budget.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS assistant_routing (id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS assistant_calls (
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, started INTEGER NOT NULL, reason TEXT NOT NULL, task TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_calls_day ON assistant_calls(started,agent);
  UPDATE assistant_routing SET config=json_remove(config,'$.permission','$.daily','$.limits')
    WHERE json_valid(config) AND (json_type(config,'$.permission') IS NOT NULL
      OR json_type(config,'$.daily') IS NOT NULL OR json_type(config,'$.limits') IS NOT NULL);
`);

export function currentPolicy(): AssistantPolicy | undefined {
  const row = db.prepare('SELECT config FROM assistant_routing WHERE id=1').get();
  return row ? JSON.parse(String(row.config)) : undefined;
}

export function initialPolicy(fixed: string): AssistantPolicy {
  return {auto:false, agents:fixed ? [fixed] : [], delegate:true,
    allowApi:false, allowUnknown:true, reserve:10, reviewAgent:'codex'};
}

export function validatePolicy(value: AssistantPolicy, rows: AssistantRouteMember[]): AssistantPolicy {
  const members = new Map(rows.map(row => [row.id, row]));
  if (!value || !Array.isArray(value.agents) || value.agents.some(id => !members.has(id)) ||
      [value.auto,value.delegate,value.allowApi,value.allowUnknown].some(v => typeof v !== 'boolean') ||
      !Number.isInteger(value.reserve) || value.reserve < 0 || value.reserve > 100 ||
      !members.get(value.reviewAgent)?.isolated) throw new Error('请检查成员、复盘通道和保留额度。');
  if (value.autoReview !== undefined && typeof value.autoReview !== 'boolean') throw new Error('请检查自动验收设置。');
  const {auto,delegate,allowApi,allowUnknown,reserve,reviewAgent} = value;
  const agents = [...new Set(value.agents)];
  if (auto && !agents.length) throw new Error('请至少选择一位可参与自动选择的成员。');
  const preferred = value.preferred || undefined;
  if (preferred !== undefined && !agents.includes(preferred)) throw new Error('默认派发成员需要先勾选授权。');
  const grants = value.apiGrants === undefined ? {} : value.apiGrants;
  if (!grants || typeof grants !== 'object' || Array.isArray(grants) ||
      Object.entries(grants).some(([id,route]) => !agents.includes(id) || typeof route !== 'string' ||
        route !== members.get(id)?.apiRoute)) throw new Error('成员的 API 连接已变更，请重新打开并核对授权。');
  return {auto,agents,delegate,allowApi,allowUnknown,reserve,reviewAgent,
    ...(preferred && { preferred }),
    ...(value.autoReview === false && { autoReview: false }),
    ...(Object.keys(grants).length && { apiGrants: grants })};
}

export function savePolicy(value: AssistantPolicy) {
  db.prepare('INSERT OR REPLACE INTO assistant_routing VALUES(1,?)').run(JSON.stringify(value));
}

// Count started calls, including errors, independently of chat deletion and billing telemetry.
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

export function recordAssistantCall(id: string, agent: string, reason: string, task = id, now = Date.now()) {
  db.prepare('INSERT INTO assistant_calls VALUES(?,?,?,?,?)').run(id,agent,now,reason,task);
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
