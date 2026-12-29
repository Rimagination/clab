import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findDef } from '../agents/definitions.js';
import { withOpencodeDb } from '../dangling.js';
import { libraryDb } from './store.js';

const writing = new Set<string>();

// All transports share the exact (agent, native session) lease, including
// custom ACP servers. A preview never takes a lease.
export function claimThread(key: string) {
  if (writing.has(key)) return;
  writing.add(key);
  return () => { writing.delete(key); };
}

export function rememberTranscript(key: string, conv: string, filename: string, version: string,
  lastRole?: string, pending = false, verified = true) {
  const db = libraryDb();
  db.prepare('DELETE FROM acp_history_pending WHERE conv_key=?').run(conv);
  db.prepare('INSERT OR REPLACE INTO native_transcript(native_key,conv_key,filename,version,last_role,pending,verified) VALUES(?,?,?,?,?,?,?)')
    .run(key, conv, filename, version, lastRole ?? null, Number(pending), Number(verified));
}

export function transcript(key: string) {
  return libraryDb().prepare('SELECT conv_key,filename,version,last_role,pending,verified FROM native_transcript WHERE native_key=?')
    .get(key) as {conv_key: string; filename: string; version: string; last_role: string | null; pending: number; verified: number | null} | undefined;
}

export function fileVersion(file: fs.Stats) {
  return file.size + ':' + file.mtimeMs;
}

// Read only a small tail when a file has changed since import. Completed or
// cancelled turns release immediately. Inferred activity expires after a crash.
function fileBusy(source: NonNullable<ReturnType<typeof transcript>>) {
  let fd: number | undefined;
  try {
    const stat = fs.lstatSync(source.filename);
    if (!stat.isFile()) return false;
    const age = Date.now() - stat.mtimeMs;
    if (age < -5000 || age > 90000) return false;
    if (fileVersion(stat) === source.version && source.pending) return true;
    // Compressed logs cannot be inspected by slicing at an arbitrary byte.
    if (/\.zst(d)?$/i.test(source.filename)) return fileVersion(stat) === source.version
      ? source.last_role === 'user' : age < 3000;
    fd = fs.openSync(source.filename, 'r');
    const buf = Buffer.alloc(Math.min(stat.size, 16384));
    const read = fs.readSync(fd, buf, 0, buf.length, stat.size - buf.length);
    for (const line of buf.toString('utf8', 0, read).split('\n').reverse()) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { return age < 3000; }
      const item = event?.message ?? event?.payload ?? event;
      const status = item?.status ?? item?.type ?? event?.type;
      if (['session.idle','task_complete','turn_aborted','complete','completed','cancelled','failed','error'].includes(status)) return false;
      if (['running','working','task_started','user.message','tool_use','tool.execution_start'].includes(status)) return true;
      if (item?.role === 'assistant' || status === 'assistant.message' || status === 'gemini') {
        return item.phase === 'commentary' || item.stop_reason === 'tool_use' || item.stopReason === 'toolUse';
      }
      if (item?.role === 'user' || status === 'user') return true;
    }
    return age < 3000 || source.last_role === 'user';
  } catch { return false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function recentlyPending(last: Record<string, unknown> | undefined) {
  if (!last) return false;
  const ts = Number(last.at);
  const age = Date.now() - (ts < 1e11 ? ts * 1000 : ts);
  if (!Number.isFinite(age) || age < -5000 || age > 90000) return false;
  if (last.role === 'user') return true;
  if (typeof last.data !== 'string') return false;
  try {
    const m = JSON.parse(last.data);
    return !m.error && (m.role === 'user' || m.finish === 'tool-calls' || m.status === 'running');
  } catch { return false; }
}

function lastDatabaseTurn(agent: string, id: string, filename: string) {
  let db: DatabaseSync | undefined;
  try {
    if (!fs.existsSync(filename)) return false;
    db = new DatabaseSync(filename, {readOnly:true});
    const sql = agent === 'hermes'
      ? 'SELECT role,timestamp AS at FROM messages WHERE session_id=? ORDER BY timestamp DESC,rowid DESC LIMIT 1'
      : 'SELECT data,time_created AS at FROM message WHERE session_id=? ORDER BY time_created DESC,id DESC LIMIT 1';
    return recentlyPending(db.prepare(sql).get(id));
  } catch { return false; }
  finally { db?.close(); }
}

export function nativeThreadBusy(agent: string, id: string): 'active' | 'recent' | undefined {
  const key = agent + ':' + id;
  if (writing.has(key)) return 'active';
  const store = findDef(agent)?.localHistory?.openCodeStore;
  if (store) {
    const active = withOpencodeDb(db => {
      try {
        const row = db.prepare('SELECT time_busy,time_idle FROM session_v2 WHERE id=?').get(id);
        if (row) return Number(row.time_busy) > Number(row.time_idle ?? 0) ? 'active' as const : undefined;
      } catch { /* Older releases use the last message instead. */ }
      return recentlyPending(db.prepare('SELECT data,time_created AS at FROM message WHERE session_id=? ORDER BY id DESC LIMIT 1').get(id))
        ? 'recent' as const : undefined;
    }, store);
    if (active !== null) return active;
  }
  if (agent === 'zcode') return lastDatabaseTurn(agent,id,path.join(os.homedir(),'.zcode','cli','db','db.sqlite'))
    ? 'recent' : undefined;
  const source = transcript(key);
  if (!source) return;
  const pending = source.filename.endsWith('.db') ? lastDatabaseTurn(agent,id,source.filename) : fileBusy(source);
  return pending ? 'recent' : undefined;
}
