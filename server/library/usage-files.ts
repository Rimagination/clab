import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { libraryDb } from './store.js';
import type { LocalUsage } from './local-usage.js';

type Receipt = LocalUsage & { at: number; agent: string; session: string; id: string; aggregate?: boolean };
type Source = 'kimicli' | 'github-copilot' | 'gemini' | 'qwen-code' | 'opencode' | 'hermes';
const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
const positiveCost = (n: unknown) => typeof n === 'number' && n > 0 && Number.isFinite(n) ? n : undefined;
const digest = (key: string) => createHash('sha256').update(key).digest('hex');
const modelId = (s: unknown) => typeof s === 'string' && /^[\w.:/@+-]{1,150}$/.test(s) && !/^sk-/i.test(s) ? s : undefined;

export function usageEvent(agent: Source, e: any, session: string, index: number): Receipt | undefined {
  let at = e?.timestamp ?? e?.time;
  let model = e?.model, input, output, cached, tokens, costUsd, estimatedCostUsd, aggregate;
  let id = e?.id ?? e?.uuid ?? e?.requestId;
  if (agent === 'kimicli') {
    const u = e?.type === 'usage.record' && e?.usageScope === 'turn' ? e.usage
      : e?.message?.type === 'StatusUpdate' ? e.message.payload?.token_usage : null;
    if (!u) return;
    const fresh = count(u.inputOther ?? u.input_other);
    cached = count(u.inputCacheRead ?? u.input_cache_read);
    if (fresh != null) input = fresh + (cached ?? 0) + (count(u.inputCacheCreation ?? u.input_cache_creation) ?? 0);
    output = count(u.output);
  } else if (agent === 'github-copilot') {
    if (e?.type !== 'session.usage_record') return;
    const u = e.data?.usage;
    const detail = (name: string) => count(Array.isArray(u?.copilotUsage?.tokenDetails)
      ? u.copilotUsage.tokenDetails.find((t:any)=>t?.tokenType === name)?.tokenCount : null);
    cached = detail('cache_read') ?? count(u?.cacheReadTokens);
    const fresh = detail('input');
    input = fresh == null ? count(u?.inputTokens) :
      fresh + (cached ?? 0) + (detail('cache_write') ?? count(u?.cacheWriteTokens) ?? 0);
    output = detail('output') ?? count(u?.outputTokens);
    model = u?.model;
  } else if (agent === 'qwen-code' || agent === 'gemini') {
    if (!['gemini','assistant'].includes(e?.type ?? e?.role)) return;
    const u = e.usageMetadata ?? e.tokens;
    input = count(u?.promptTokenCount ?? u?.prompt ?? u?.input_tokens ?? u?.input);
    cached = count(u?.cachedContentTokenCount ?? u?.cached_tokens ?? u?.cached);
    output = count(u?.candidatesTokenCount ?? u?.candidates ?? u?.output_tokens ?? u?.output);
    tokens = count(u?.totalTokenCount ?? u?.total_tokens ?? u?.total);
    const thoughts = count(u?.thoughtsTokenCount ?? u?.thoughts_tokens ?? u?.thoughts);
    if (thoughts && output != null && (tokens == null || (input ?? 0) + output + thoughts === tokens)) output += thoughts;
  } else if (agent === 'opencode') {
    if (e?.role !== 'assistant') return;
    const u = e.tokens;
    at = e.time?.created;
    model = e.modelID;
    cached = count(u?.cache?.read);
    if (count(u?.input) != null) input = u.input + (cached ?? 0) + (count(u.cache?.write) ?? 0);
    if (count(u?.output) != null) output = u.output + (count(u.reasoning) ?? 0);
    tokens = count(u?.total);
    estimatedCostUsd = positiveCost(e.cost);
  } else {
    if (count(e?.input_tokens) == null || count(e.output_tokens) == null) return;
    at = e.started_at;
    cached = count(e.cache_read_tokens);
    input = e.input_tokens + (cached ?? 0) + (count(e.cache_write_tokens) ?? 0);
    output = e.output_tokens;
    costUsd = positiveCost(e.actual_cost_usd);
    if (!costUsd) estimatedCostUsd = positiveCost(e.estimated_cost_usd);
    aggregate = true;
    id = JSON.stringify([e.model,e.billing_provider]);
  }
  if (tokens == null && input != null && output != null) tokens = input + output;
  const ms = typeof at === 'number' ? Math.floor(at < 1e11 ? at*1000 : at) : Date.parse(at);
  if (!session || !Number.isSafeInteger(ms) || ms <= 0 || (!tokens && !input && !output)) return;
  const scope = digest(agent+':'+session);
  const event = digest(JSON.stringify([scope,id || [ms,index]]));
  return {agent,session:scope,at:ms,id:'native-'+event,model:modelId(model),input,output,cached,tokens,costUsd,estimatedCostUsd,aggregate};
}

// Headless Gemini may provide just one final stats object. Never add it
// to itemized receipts from the same session.
function* geminiTotals(e: any, session: string) {
  const stats = e?.stats ?? e?.result?.stats;
  if (!stats) return;
  const models = stats.models ?? { [e.model ?? '']: stats };
  for (const [model, entry] of Object.entries<any>(models)) {
    const r = usageEvent('gemini', {type:'gemini',id:'summary:'+model, timestamp:e.timestamp ?? e.time,
      model,tokens:entry?.tokens ?? entry},session,0);
    if (r) yield {...r,aggregate:true};
  }
}

// Fixed vendor directories only. No symlinks, config commands or message content in the cache.
async function* files(dir: string, depth = 6): AsyncGenerator<string> {
  if (depth < 0 || !lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return;
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    const path = join(dir,entry.name);
    if (entry.isDirectory()) yield* files(path, depth - 1);
    else if (entry.isFile()) yield path;
  }
}
async function* logs(agent: Source, path: string) {
  const parent = dirname(path);
  let session = basename(parent);
  if (agent === 'kimicli' && basename(dirname(parent)) === 'agents') session = basename(dirname(dirname(parent)));
  if (agent === 'qwen-code' || agent === 'gemini') session = basename(path).replace(/\.jsonl?$/, '');
  let index = 0;
  if (path.endsWith('.json')) {
    const value = JSON.parse(readFileSync(path,'utf8'));
    if (agent === 'opencode') {
      const r = usageEvent(agent,value,value.sessionID || session,index);
      if (r) yield r;
    } else if (Array.isArray(value?.messages)) for (const e of value.messages) {
      const r = usageEvent(agent,e,value.sessionId || session,index++);
      if (r) yield r;
    } else if (agent === 'gemini') yield* geminiTotals(value,value?.sessionId || session);
    return;
  }
  const lines = createInterface({input:createReadStream(path),crlfDelay:Infinity});
  for await (const line of lines) {
    let e;
    try { e=JSON.parse(line); } catch { continue; }
    const explicit = e?.sessionId ?? e?.session_id;
    if (typeof explicit === 'string' && explicit) session = explicit;
    const r = usageEvent(agent,e,session,index++);
    if (r) yield r;
    else if (agent === 'gemini') yield* geminiTotals(e,session);
  }
}
function* database(agent: Source, path: string) {
  const db = new DatabaseSync(path,{readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=300; PRAGMA query_only=ON');
    if (agent === 'opencode') {
      for (const row of db.prepare('SELECT id, session_id, data FROM message').iterate()) {
        let item;
        try { item=JSON.parse(String(row.data)); } catch { continue; }
        const r = usageEvent(agent,{...item,id:row.id},String(row.session_id),0);
        if (r) yield r;
      }
    } else {
      const split = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_model_usage'").get();
      const seen = new Set<string>();
      if (split) for (const row of db.prepare('SELECT u.*, s.started_at FROM session_model_usage u JOIN sessions s ON s.id=u.session_id').iterate()) {
        if (!row.model) continue;
        const r = usageEvent(agent,row,String(row.session_id),0);
        if (r) {
          seen.add(String(row.session_id));
          yield r;
        }
      }
      for (const row of db.prepare('SELECT *, id AS session_id FROM sessions').iterate()) {
        if (seen.has(String(row.session_id))) continue;
        const r = usageEvent(agent,row,String(row.session_id),0);
        if (r) yield r;
      }
    }
  } finally { db.close(); }
}

// Called only by an explicit statistics import. A changed file replaces its own
// records atomically. Reopened copies share event IDs across files and formats.
export async function refreshUsageFiles(home = homedir()) {
  const db = libraryDb();
  db.exec(`CREATE TABLE IF NOT EXISTS usage_files (file TEXT PRIMARY KEY, version TEXT, data TEXT NOT NULL)`);
  const saved = db.prepare('SELECT version FROM usage_files WHERE file=?');
  const put = db.prepare('INSERT OR REPLACE INTO usage_files VALUES (?,?,?)');
  let complete = true;
  const sources: [Source,string,RegExp][] = [
    ['kimicli',join(home,'.kimi','sessions'),/^wire\.jsonl$/],
    ['kimicli',join(home,'.kimi-code','sessions'),/^wire\.jsonl$/],
    ['github-copilot',join(home,'.copilot','session-state'),/^events\.jsonl$/],
    ['gemini',join(home,'.gemini','tmp'),/\.jsonl?$/],
    ['qwen-code',join(home,'.qwen','projects'),/\.jsonl$/],
    ['opencode',join(home,'.local','share','opencode','storage','message'),/\.json$/],
  ];
  async function scan(agent: Source, path: string, sqlite = false) {
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (!stat?.isFile()) return;
    if (!sqlite && stat.size > 64*1024*1024) {complete=false;return;}
    const wal = sqlite && lstatSync(path+'-wal',{throwIfNoEntry:false});
    const file = digest(path), version = JSON.stringify([2,stat.size,stat.mtimeMs,wal && wal.size,wal && wal.mtimeMs]);
    if (saved.get(file)?.version === version) return;
    const out: Receipt[] = [];
    for await (const r of sqlite ? database(agent,path) : logs(agent,path)) out.push(r);
    put.run(file,version,JSON.stringify(out));
  }
  for (const [agent,dir,pattern] of sources) {
    try {
      for await (const path of files(dir)) {
        if (!pattern.test(basename(path))) continue;
        if ((agent === 'gemini' || agent === 'qwen-code') && basename(dirname(path)) !== 'chats') continue;
        try { await scan(agent,path); } catch { complete=false; }
      }
    } catch { complete=false; }
  }
  for (const [agent,path] of [['opencode',join(home,'.local','share','opencode','opencode.db')],
    ['hermes',join(home,'.hermes','state.db')]] as const) {
    try { if (existsSync(path)) await scan(agent,path,true); } catch { complete=false; }
  }
  return complete;
}

export function usageFileRecords(db: DatabaseSync, excluded: Iterable<string>): Receipt[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_files'").get()) return [];
  const omit = new Set(Array.from(excluded,digest));
  const records = new Map<string,Receipt>();
  for (const file of db.prepare('SELECT data FROM usage_files').iterate()) {
    const rows: Receipt[] = JSON.parse(String(file.data));
    for (const row of rows) if (!omit.has(row.session)) records.set(row.id,row);
  }
  const itemized = new Set<string>();
  for (const r of records.values()) if (r.agent === 'gemini' && !r.aggregate) itemized.add(r.session);
  return [...records.values()].filter(r=>!r.aggregate || !itemized.has(r.session));
}
