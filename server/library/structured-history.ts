import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { importOpenCodeFiles } from './opencode-files.js';
import { replayGemini } from './gemini-history.js';
import { allAgentDefs, RETIRED_AGENT_IDS, type AgentDefinition } from '../agents/definitions.js';
import { cursorStore, importHermes, importOpenCode } from './database-history.js';
import { addText, directory, importSnapshot, prose, timestamp, type Snapshot, type HistoryStats } from './session-history.js';
import { fileVersion } from './thread-guard.js';
import { getMeta, setMeta } from './store.js';

type Format = NonNullable<AgentDefinition['localHistory']>['format'];
const limit = 64 * 1024 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function object(line: string) {
  try { return JSON.parse(line); } catch { return undefined; }
}

function ingest(s: Snapshot, entry: any, format: Format) {
  if (!entry || typeof entry !== 'object' || entry.isSidechain || entry.isMeta || entry.hidden ||
      entry.synthetic || entry.isSynthetic || entry.internal || entry.parent_tool_use_id || entry.parentSessionId ||
      entry.isSideChain || entry.isApiErrorMessage || entry.summary === true) return;
  const type = entry.type;
  const data = type === 'session.start' || type === 'user.message' || type === 'assistant.message' ? entry.data : entry;
  if (!data || data.internal || data.hidden || data.synthetic || data.isMeta || data.parentSessionId) return;
  const id = data.sessionId ?? data.session_id ?? data.sessionID ?? data.conversationId ?? data.threadId
    ?? data.session?.id ?? data.info?.sessionID ?? (format === 'cursor' ? data.chatId : undefined)
    ?? (type === 'session' || Array.isArray(data.messages) ? data.id : undefined);
  if (typeof id === 'string' && id) {
    if (s.id && s.id !== id) throw new Error('mixed session identities');
    s.id = id;
  }
  s.cwd ??= directory(data.cwd ?? data.directory ?? data.workingDirectory ?? data.working_directory ??
    data.work_dir ?? data.context?.cwd ?? data.workspace?.path ?? data.session?.cwd ?? data.info?.path?.cwd);
  s.created ??= timestamp(data.startTime ?? data.created_at ?? data.createdAt);
  if (!s.title && typeof data.title === 'string') s.title = data.title;
  if (format === 'gemini') s.updated ??= timestamp(data.lastUpdated);
  if (Array.isArray(data.turns)) {
    for (const turn of data.turns) ingest(s, turn, format);
    return;
  }
  if (Array.isArray(data.messages)) {
    for (const m of data.messages) ingest(s,m,format);
    return;
  }
  if (['session.idle','turn.completed','turn.failed','session.error','session.shutdown'].includes(type)) {
    s.pending = false;
    return;
  }
  const m = data.message && typeof data.message === 'object' ? data.message : data.info?.role ? data.info : data;
  if (m.error || m.is_error || m.isError || m.hidden || m.internal || m.isSidechain ||
      ['failed','error','cancelled','aborted'].includes(m.status ?? m.finish) || m.phase === 'commentary') return;
  const at = entry.timestamp ?? entry.created_at ?? entry.createdAt ?? m.timestamp ?? m.time?.created ?? entry.time;
  const role = m.role ?? data.role ?? (type === 'user.message' ? 'user' : type === 'assistant.message' ? 'assistant' : type);
  if (m.isMeta || m.hidden || m.synthetic || m.tool_call_id || m.toolCallId || m.isSynthetic ||
      ['tool','tool_result','reasoning','agent_thought_chunk'].includes(type)) return;
  const text = m.content ?? m.parts ?? data.parts ?? m.text ?? (typeof data.message === 'string' ? data.message : undefined);
  if (format === 'kimi' && m.type === 'TurnBegin') addText(s,'user',m.payload?.user_input,at);
  else if (format === 'grok' && type === 'result') {
    if (s.messages.at(-1)?.role === 'user') addText(s,'assistant',data.result,at);
  } else addText(s,role === 'gemini' || role === 'model' ? 'assistant' : role,text,at);
  if (m.stop_reason === 'tool_use' || m.toolRequests?.length || type === 'tool.execution_start') s.pending = true;
  if (m.type === 'TurnEnd' || m.type === 'TurnCancel') s.pending = false;
}

// Merge deltas before trimming whitespace. Do not turn a cancelled partial
// response into a completed assistant turn or copy a child agent's output.
function ingestStream(s: Snapshot, records: any[], format: Format) {
  let pending = '';
  let at: unknown;
  const flush = () => {
    if (pending) addText(s, 'assistant', pending, at);
    pending = '';
  };
  for (const row of records) {
    if (!row || row.parent_tool_use_id || row.parentSessionId || row.hidden || row.internal || row.isSidechain) continue;
    const m = row.message ?? row;
    const chunk = format === 'kimi' && m.type === 'ContentPart' && m.payload?.type === 'text'
      ? m.payload.text : format === 'grok' && row.type === 'text' ? row.data : undefined;
    if (typeof chunk === 'string' && !m.hidden && !m.internal) {
      pending = (pending + chunk).slice(0, 50000);
      at = row.timestamp ?? row.time;
      continue;
    }
    if (['TurnCancel','TurnFailed','error'].includes(m.type) || row.type === 'error' || row.is_error) {
      pending = '';
      s.pending = false;
      continue;
    }
    if (row.type === 'assistant' && pending && prose(m.content)) pending = '';
    if (['TurnBegin','TurnEnd'].includes(m.type) || ['result','user'].includes(row.type) || row.role === 'user') flush();
    ingest(s,row,format);
  }
  if (pending) s.pending = true;
}

async function metadata(folder: string, name: string) {
  const filename = path.join(folder, name);
  const info = await lstat(filename).catch(() => undefined);
  if (info?.isFile() && info.size < 1024 * 1024) return object(await readFile(filename, 'utf8'));
}

async function parseFile(filename: string, format: Format) {
  if (format === 'cursor' && path.basename(filename) === 'store.db') return cursorStore(filename);
  const raw = (await readFile(filename,'utf8')).replace(/^\uFEFF/,'');
  const s: Snapshot = {messages:[]};
  if (filename.endsWith('.txt')) {
    // Cursor transcript exports delimit each speaker on its own line.
    for (const part of raw.split(/^(?=user:\s*$|assistant:\s*$)/m)) {
      const block = /^(user|assistant):\s*\r?\n([\s\S]*)/.exec(part);
      if (!block) continue;
      const body = block[2].split(/^\[(?:Tool call|Tool result|Thinking)\b/im)[0];
      addText(s,block[1],body.replace(/<\/?user_query>/g,''));
    }
  } else if (filename.endsWith('.json')) {
    const data = object(raw);
    if (Array.isArray(data)) for (const row of data) ingest(s,row,format);
    else ingest(s,data,format);
  } else {
    const records = raw.split('\n').filter(line => line.trim()).map(object).filter(Boolean);
    if (format === 'gemini') {
      if (records[0]?.sessionId === 'skills-list-session') return s;
      ingest(s, replayGemini(records), format);
      if (s.id && !s.messages.length && records.some(r => r.$rewindTo || r.$patch?.removeIds || r.$set?.messages)) s.cleared = true;
    }
    else if (format === 'kimi' || format === 'grok') ingestStream(s, records, format);
    else for (const row of records) ingest(s,row,format);
  }
  const parent = path.dirname(filename);
  if ((format === 'gemini' || format === 'qwen') && !s.cwd) {
    const root = path.join(parent,'..','.project_root');
    const info = await lstat(root).catch(()=>undefined);
    if (info?.isFile() && info.size < 4096) s.cwd = directory(await readFile(root,'utf8'));
  }
  // IDE transcript filenames are not evidence of a Cursor CLI session.
  if (format === 'cursor' && !s.id) {
    const stem = path.parse(filename).name;
    if (uuid.test(stem)) { s.id = stem; s.unverified = true; }
  }
  if (format === 'kimi' || format === 'copilot') {
    const session = path.basename(path.dirname(parent)) === 'agents' ? path.dirname(path.dirname(parent)) : parent;
    const folder = path.basename(session);
    if (format === 'kimi') {
      const meta = await metadata(session, 'session.json') ?? await metadata(session, 'metadata.json');
      if (meta) ingest(s, {type:'session', id:meta.session_id ?? meta.sessionId ?? meta.id,
        cwd:meta.cwd ?? meta.work_dir ?? meta.workDir, title:meta.title}, format);
      if (!s.cwd) {
        const config = await metadata(path.resolve(session, '../../..'), 'metadata.json');
        const work = path.basename(path.dirname(session));
        if (Array.isArray(config?.work_dirs)) for (const dir of config.work_dirs) {
          if (typeof dir?.path === 'string' && (dir.last_session_id === folder ||
              createHash('md5').update(dir.path).digest('hex') === work)) {
            s.cwd = directory(dir.path);
            break;
          }
        }
      }
    }
    if (uuid.test(folder) || /^\d{8}[-_]\w{6,}$/.test(folder)) {
      if (s.id && s.id !== folder) throw new Error('mixed session identities');
      s.id = folder;
    }
  }
  return s;
}

function accepts(format: Format, name: string, parent: string) {
  if (/^(?:agent-|subagent-|settings\.|metadata\.|usage\.|tools?\.)/i.test(name)) return false;
  if (format === 'gemini') return parent === 'chats' && /^session-.*\.jsonl?$/.test(name);
  if (format === 'copilot') return name === 'events.jsonl';
  if (format === 'kimi') return name === 'context.jsonl' || name === 'wire.jsonl';
  if (format === 'cursor') return name === 'store.db' || /\.(?:jsonl?|txt)$/i.test(name);
  if (format === 'qwen') return parent === 'chats' && /\.jsonl?$/.test(name);
  return /\.(?:jsonl?|ndjson)$/i.test(name);
}

async function* files(root: string, format: Format, depth=0): AsyncGenerator<string> {
  if (depth > 5) return;
  const entries = await readdir(root,{withFileTypes:true}).catch(()=>[]);
  for (const e of entries) {
    if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
    const f = path.join(root,e.name);
    if (e.isDirectory()) {
      if (['subagents','tool-results','node_modules','cache','artifacts','attachments'].includes(e.name)) continue;
      if ((format === 'gemini' || format === 'qwen') && depth === 1 && e.name !== 'chats') continue;
      if (format === 'kimi' && path.basename(root) === 'agents' && e.name !== 'main') continue;
      if (format === 'cursor' && depth === 1 && path.basename(path.dirname(root)) === 'projects' && e.name !== 'agent-transcripts') continue;
      yield* files(f,format,depth+1);
    } else if (e.isFile() && accepts(format,e.name,path.basename(root))) {
      if (format === 'kimi' && e.name === 'wire.jsonl' && entries.some(s=>s.name === 'context.jsonl')) continue;
      yield f;
    }
  }
}

// Standard JSON transcripts require an explicit role and visible message text.
// No CLI is launched to discover history. A future/custom transport inherits
// this convention without needing an edit to the library or the chat router.
export async function importRegisteredHistories(mirrors: Map<string,string>,
    selected?: { agent: string; id: string; filename: string }) {
  const results: HistoryStats[] = [];
  for (const def of allAgentDefs()) {
    const { id, kind, custom } = def.descriptor;
    if (selected && selected.agent !== id) continue;
    if (RETIRED_AGENT_IDS.includes(id) || !/^[a-z0-9_-]+$/i.test(id)) continue;
    const spec = def.localHistory;
    if (spec?.format === 'dedicated') continue;
    if (spec?.openCodeStore && !selected) {
      const db = importOpenCode(mirrors,id,spec.openCodeStore);
      await importOpenCodeFiles(mirrors, id, spec.openCodeStore, db);
      if (db.imported || db.skipped || db.error) results.push(db);
      if (spec.format === 'opencode') continue;
    }
    if (kind === 'http' || kind === 'mcp') continue;
    const stats: HistoryStats = {source:id, imported:0, skipped:0};
    let failures = 0;
    const home = os.homedir();
    if (spec?.format === 'hermes' && !selected) {
      try { importHermes(path.join(process.env.HERMES_HOME || path.join(home,'.hermes'),'state.db'), mirrors, stats); }
      catch { failures++; }
    }
    const roots = (!custom && spec?.roots || ['.' + id + '/sessions']).map(rel=>path.resolve(home,rel));
    if (id === 'qwen-code' && process.env.QWEN_HOME) roots.unshift(path.resolve(process.env.QWEN_HOME,'projects'));
    for (const root of new Set(roots)) {
      if (!(await lstat(root).catch(()=>undefined))?.isDirectory()) continue;
      if (selected) {
        const base = await realpath(root).catch(() => undefined);
        if (!base || !selected.filename.startsWith(base + path.sep)) continue;
      }
      for await (const filename of selected ? [selected.filename] : files(root,spec?.format)) {
        try {
          const file = await stat(filename);
          const version = fileVersion(file);
          const marker = 'local-json-v2:' + createHash('sha256').update(id).update(filename).digest('hex');
          if (!file.size || (file.size > limit && !filename.endsWith('.db')) || getMeta(marker) === version) { stats.skipped++; continue; }
          const s = await parseFile(filename,spec?.format);
          if (selected && s.id !== selected.id) { stats.skipped++; continue; }
          if (fileVersion(await stat(filename)) !== version) { stats.skipped++; continue; }
          importSnapshot(stats, mirrors, s, {file:filename, version, modified:file.mtimeMs, reparse:true});
          setMeta(marker,version);
        } catch { failures++; }
      }
    }
    if (failures) stats.error = failures + ' 份本机记录暂时无法读取';
    if (failures || stats.imported || stats.skipped) results.push(stats);
  }
  return results;
}
