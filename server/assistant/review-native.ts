import { draftSuffix } from './observations.js';
import { createHash } from 'node:crypto';
import { setImmediate as yieldThread } from 'node:timers/promises';
import { conversationAgent } from '../../shared/conversation-agent.js';
import db, { withTransaction } from '../db.js';
import { libraryDb, type LibraryMessage } from '../library/store.js';
import { mirroredSessions } from '../library/agent-history.js';
import { eligible, settings } from './learning-access.js';
import type { ReviewSource } from './review.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS assistant_native_review (
    id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
    scanned INTEGER NOT NULL DEFAULT 0, cutoff INTEGER NOT NULL DEFAULT 0,
    conversations INTEGER NOT NULL DEFAULT 0, pairs INTEGER NOT NULL DEFAULT 0, partial INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO assistant_native_review(id) VALUES(1);
  CREATE TABLE IF NOT EXISTS assistant_native_candidates (
    id TEXT PRIMARY KEY, conv TEXT NOT NULL, question INTEGER NOT NULL, answer INTEGER NOT NULL,
    agent TEXT NOT NULL, at INTEGER NOT NULL, score INTEGER NOT NULL, reviewed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS assistant_native_waiting ON assistant_native_candidates(reviewed,score,at);
`);
type Native = {id:string;conv:string;question:number;answer:number;agent:string;at:number;score:number};
const config = () => db.prepare('SELECT * FROM assistant_native_review WHERE id=1').get()!;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const normalized = (text: string) => text.trim().replace(/\s+/g, ' ');
const pairId = (q: string, a: string) => 'native:' + digest(normalized(q) + '\n' + normalized(a));

export function nativeStatus() {
  const row = config();
  const counts = db.prepare(`SELECT count(*) total, count(CASE WHEN reviewed>0 THEN 1 END) done
    FROM assistant_native_candidates`).get()!;
  return { enabled: !!row.enabled, scanned: Number(row.scanned), conversations: Number(row.conversations),
    pairs: Number(row.pairs), partial: !!row.partial, candidates: Number(counts.total), reviewed: Number(counts.done) };
}

export function configureNative(action: 'on'|'off'|'clear') {
  if (action === 'clear') {
    db.exec('DELETE FROM assistant_native_candidates');
    db.prepare('UPDATE assistant_native_review SET cutoff=?,conversations=0,pairs=0,scanned=0').run(Date.now());
  } else {
    db.prepare('UPDATE assistant_native_review SET enabled=?,scanned=0').run(Number(action === 'on'));
  }
}

function accessible(allow: ReturnType<typeof eligible>) {
  const keys = new Set<string>();
  for (const row of db.prepare(`SELECT conv_key,native_key FROM local_conversation_links
      UNION ALL SELECT agent_id||':'||sdk_session_id,NULL FROM sessions WHERE sdk_session_id IS NOT NULL`).all()) {
    keys.add(String(row.conv_key));
    if (row.native_key) keys.add(String(row.native_key));
  }
  const mirrors = mirroredSessions();
  for (const [native, key] of [...mirrors]) mirrors.set(key, native);
  return (conv: string, agent: string) => {
    const mirror = mirrors.get(conv);
    return !keys.has(conv) && allow(conv,agent) && (!mirror || !keys.has(mirror) && allow(mirror,agent));
  };
}

// Only a local priority score. The model sees both sides and decides if the
// apparent correction, blocker or repeated behavior is actually significant.
export function valueScore(text: string) {
  if (!text || text.endsWith(draftSuffix) || text.length > 4000 || /^(?:[<#{\[]|system:|developer:|you are |task:|automation:|用户消息|继续已暂停|Clab 重启)/i.test(text) ||
    /(?:<system-reminder>|<environment_context>|AGENTS\.md instructions|tool_result|tool_use|assistant to=|user_instructions|定时任务触发|自动化执行|复盘跨 Agent|会话交接|permission_mode)/i.test(text)) return 0;
  if (/以后|下次|每次|一律|不要再|默认用|我习惯|我更喜欢|请记住|always |from now on|i prefer/i.test(text)) return 9;
  if (/不对|错了|还是没|不是这样|不要|别再|应该|改成|而不是|纠正|instead of|wrong|prefer/i.test(text)) return 7;
  if (/失败|卡住|为什么|没显示|未完成|做不到|报错|不成功|没解决|问题还|待处理|blocked|still not|failed/i.test(text)) return 6;
  if (/我正在|我在做|我最近|我打算|我想要|我的工作|工作流|批量|自动化|定期|反复|i'm working|my workflow/i.test(text)) return 5;
  if (/上次|第.{1,4}次|后续要|请把|按[^，。\n]{1,20}(?:保留|分别|逐|分|排序)|last time|next time/i.test(text)) return 3;
  return 0;
}

// Only transcript coordinates and a digest enter chat.db. The external
// history remains in the local library and is never promoted to a Clab chat.
export async function indexNativeHistory(now: number, partial = false, signal?: AbortSignal) {
  const initial = config();
  if (!initial.enabled || !settings().enabled) return;
  const library = libraryDb();
  const allow = accessible(eligible());
  const own = new Set<string>();
  for (const row of db.prepare("SELECT content FROM messages WHERE role='user' AND length(content)<=5000").iterate())
    own.add(digest(normalized(String(row.content))));
  const read = library.prepare(`SELECT seq,role,ts,substr(content,1,50000) content FROM msg
    WHERE conv_key=? AND role IN ('user','assistant') ORDER BY seq`);
  const candidates = new Map<string,Native>();
  const seen = new Set<string>();
  let pairs = 0, conversations = 0;
  // Library imports default to archived=1. It controls placement in the
  // history browser, separate from archived Clab sessions or an opt-out.
  const rows = library.prepare(`SELECT conv_key,agent,source,updated_at FROM conv WHERE source<>'own'
    AND conv_key NOT IN (SELECT conv_key FROM deleted_conversation) ORDER BY updated_at DESC,conv_key`).all();
  for (const row of rows) {
    const conv = String(row.conv_key);
    const agent = conversationAgent(String(row.agent ?? ''),String(row.source));
    if (agent === 'unknown' || !allow(conv, agent)) continue;
    if (++conversations % 20 === 0) {
      await yieldThread();
      if (signal?.aborted || !settings().enabled || !config().enabled) return;
    }
    let user: LibraryMessage | undefined, answer: LibraryMessage | undefined;
    const save = () => {
      if (!user || !answer || !user.content.trim() || !answer.content.trim()) return;
      const at = Number(user.ts ?? row.updated_at ?? 0);
      if (at <= Number(initial.cutoff) || user.content.length > 4000 || own.has(digest(normalized(user.content)))) return;
      const id = pairId(user.content, answer.content);
      if (seen.has(id)) return;
      seen.add(id);
      pairs++;
      const score = valueScore(user.content.trim());
      if (score) candidates.set(id, { id,conv,agent,at,question:user.seq,answer:answer.seq,score });
    };
    for (const msg of read.all(conv) as unknown as LibraryMessage[]) {
      if (msg.role === 'user') { save(); user=msg; answer=undefined; }
      else if (msg.content.trim()) answer=msg;
    }
    save();
  }
  if (signal?.aborted || !settings().enabled || !config().enabled || initial.cutoff !== config().cutoff) return;
  withTransaction(() => {
    const remove = db.prepare('DELETE FROM assistant_native_candidates WHERE id=?');
    for (const row of db.prepare('SELECT id FROM assistant_native_candidates').all()) {
      if (!candidates.has(String(row.id))) {
        remove.run(row.id);
        db.prepare('DELETE FROM assistant_review_notes WHERE EXISTS(SELECT 1 FROM json_each(refs) WHERE value=?)').run(row.id);
      }
    }
    const insert = db.prepare(`INSERT INTO assistant_native_candidates(id,conv,question,answer,agent,at,score)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET conv=excluded.conv,question=excluded.question,
      answer=excluded.answer,agent=excluded.agent,at=excluded.at,score=excluded.score`);
    for (const c of candidates.values()) insert.run(c.id,c.conv,c.question,c.answer,c.agent,c.at,c.score);
    db.prepare('UPDATE assistant_native_review SET scanned=?,conversations=?,pairs=?,partial=?')
      .run(now,conversations,pairs,Number(partial));
  });
}

export async function syncNative(now: number, signal: AbortSignal) {
  const state = config();
  if (!state.enabled || Number(state.scanned) > now - 20 * 3600000) return;
  const { refreshReviewLibrary } = await import('../library/usage-bootstrap.js');
  const complete = await refreshReviewLibrary();
  if (!signal.aborted) await indexNativeHistory(now, !complete, signal);
}

export function nativeAccess(allow: ReturnType<typeof eligible>) {
  if (!config().enabled) return;
  const canRead = accessible(allow);
  const library = libraryDb();
  const find = db.prepare('SELECT * FROM assistant_native_candidates WHERE id=?');
  // Imported titles often contain the first user message verbatim. Only
  // expose an explicit rename to the local source list.
  const read = library.prepare(`SELECT substr(a.content,1,50000) AS answer,u.content AS question,substr(c.user_title,1,50) AS title
    FROM conv c JOIN msg u ON c.conv_key=u.conv_key JOIN msg a ON c.conv_key=a.conv_key
    WHERE c.conv_key=? AND u.seq=? AND a.seq=? AND u.role='user' AND a.role='assistant' AND c.source<>'own'
    AND NOT EXISTS(SELECT 1 FROM deleted_conversation WHERE conv_key=c.conv_key)`);
  const source = (id: string): ReviewSource | undefined => {
    const item = find.get(id) as unknown as Native | undefined;
    if (!item || !canRead(item.conv,item.agent)) return;
    const pair = read.get(item.conv,item.question,item.answer);
    if (!pair || pairId(String(pair.question),String(pair.answer)) !== id) return;
    return {messageId:id,sessionId:item.conv,libraryKey:item.conv,agentId:item.agent,at:item.at,project:null,
      title:String(pair.title || ''), answer:String(pair.answer), question:String(pair.question)};
  };
  return {source};
}

export function nativeBatch(allow: ReturnType<typeof eligible>, now: number) {
  const access = nativeAccess(allow);
  if (!access) return [];
  // Keep new work visible while older corrections are still being reviewed.
  const ranked = db.prepare(`WITH ranked AS (
    SELECT id,agent,at,score + CASE WHEN at>=? THEN 5 ELSE 0 END AS priority
    FROM assistant_native_candidates WHERE reviewed=0
  ) SELECT id FROM (
    SELECT *,row_number() OVER(PARTITION BY agent ORDER BY priority DESC,at DESC,id) AS position FROM ranked
  ) ORDER BY position,priority DESC,at DESC LIMIT 60`).all(now - 7 * 86400000);
  const rows: ReviewSource[] = [];
  const conversations = new Set<string>();
  for (const {id} of ranked) {
    const source = access.source(String(id));
    if (!source || conversations.has(source.sessionId)) continue;
    rows.push(source);
    conversations.add(source.sessionId);
  }
  return rows;
}
