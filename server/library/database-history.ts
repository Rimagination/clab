import path from 'node:path';
import os from 'node:os';
import type { NativeHistoryEntry } from '../agents/types.js';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';
import { withOpencodeDb, opencodeDbPath } from '../dangling.js';
import { addText, directory, importSnapshot, prose, timestamp, visibleOpenCodeTurn, type Snapshot, type HistoryStats } from './session-history.js';
import { transcript } from './thread-guard.js';
import { isDeletedLibraryConversation } from './store.js';

function columns(db: DatabaseSync, table: string) {
  return new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(c => String(c.name)));
}
function parse(raw: unknown) {
  if (typeof raw !== 'string') return;
  try { return JSON.parse(raw); } catch { return; }
}

// CLI stores may only expose a JSON header and opaque binary blobs. Read
// bounded metadata, never infer chronology or prose from binary strings.
export function cursorStore(file: string): Snapshot {
  const result: Snapshot = {messages: []};
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=200');
    if (!columns(db, 'meta').has('value')) return result;
    const parent = path.basename(path.dirname(file));
    for (const {value} of db.prepare('SELECT value FROM meta WHERE length(value) < 1048576 LIMIT 32').iterate()) {
      const raw = value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value);
      const meta = parse(/^(?:[0-9a-f]{2})+$/i.test(raw) ? Buffer.from(raw, 'hex').toString('utf8') : raw);
      if (!meta || meta.parentSessionId || meta.archived || meta.deleted) continue;
      const id = meta.sessionId ?? meta.session_id ?? meta.chatId ?? meta.agentId ?? meta.id;
      if (typeof id !== 'string' || id !== parent || !/^[a-z0-9][a-z0-9_-]{7,127}$/i.test(id)) continue;
      result.id = id;
      result.cwd = directory(meta.cwd ?? meta.workspacePath ?? meta.workspace?.path);
      result.title = typeof meta.name === 'string' ? meta.name : typeof meta.title === 'string' ? meta.title : 'Cursor · ' + id.slice(-8);
      result.created = timestamp(meta.createdAt);
      result.updated = timestamp(meta.updatedAt);
      result.listed = true;
      if (Array.isArray(meta.messages)) for (const m of meta.messages) {
        if (m && !m.hidden && !m.internal && !m.synthetic && !m.error && !m.tool_call_id) addText(result, m.role, m.content, m.timestamp);
      }
      break;
    }
    return result;
  } finally { db.close(); }
}

// Muse owns the journal. Read only its public listing fields, never follow
// session_log_path or use search_text/first_user_prompt as a transcript.
export function museEntries(onlyId?: string): NativeHistoryEntry[] {
  const base = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share');
  const file = path.join(base, 'muse', 'session-index.db');
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=200');
    const cols = columns(db, 'sessions');
    if (!cols.has('session_id') || !cols.has('workspace_root')) return [];
    const fields = ['session_id','workspace_root','title','created_at_us','updated_at_us','status'].filter(k => cols.has(k));
    const filters = ['msp_parent_session_id','msp_spawned_by_parent_session_id','deleted_at_us','archived_at_us']
      .filter(k => cols.has(k)).map(k => k + ' IS NULL');
    if (cols.has('prompt_count')) filters.push('prompt_count > 0');
    if (onlyId) filters.push('session_id = ?');
    const sql = 'SELECT ' + fields.join(',') + ' FROM sessions' + (filters.length ? ' WHERE ' + filters.join(' AND ') : '');
    const rows: NativeHistoryEntry[] = [];
    for (const row of db.prepare(sql).iterate(...(onlyId ? [onlyId] : []))) {
      const cwd = directory(row.workspace_root);
      if (!cwd || typeof row.session_id !== 'string' ||
          /^(deleted|archived|running|busy|active|in_progress)$/i.test(String(row.status))) continue;
      rows.push({id:row.session_id, cwd,
        title:typeof row.title === 'string' && row.title.trim() || 'Muse · ' + row.session_id.slice(-8),
        created:Math.floor(Number(row.created_at_us) / 1000) || undefined,
        updated:Math.floor(Number(row.updated_at_us) / 1000) || 0});
    }
    return rows;
  } finally { db.close(); }
}

export function importOpenCode(mirrors: Map<string,string>, agent: string, store: string, onlyId?: string) {
  const stats: HistoryStats = {source:agent, imported:0, skipped:0};
  const file = opencodeDbPath(store);
  if (!file) return stats;
  const complete = withOpencodeDb(db => {
    const seen = new Set<string>();
    for (const modern of [true, false]) {
      const sessions = modern ? 'session_v2' : 'session';
      const messages = modern ? 'session_message' : 'message';
      const parts = modern ? 'session_part' : 'part';
      const sc = columns(db,sessions), mc = columns(db,messages), pc = columns(db,parts);
      if (!sc.has('id') || !mc.has('session_id') || !mc.has('data')) continue;
      const order = mc.has('seq') ? 'seq' : mc.has('time_created') ? 'time_created,id' : 'id';
      const messagesFor = db.prepare('SELECT * FROM ' + messages + ' WHERE session_id=? ORDER BY ' + order);
      const scoped = pc.has('session_id');
      const partsFor = pc.has('message_id') && pc.has('data')
        ? db.prepare('SELECT data FROM ' + parts + ' WHERE message_id=?' + (scoped ? ' AND session_id=?' : '') +
            ' ORDER BY ' + (pc.has('ordinal') ? 'ordinal' : pc.has('id') ? 'id' : 'rowid')) : null;
      const conditions = ['parent_id','time_deleted'].filter(k=>sc.has(k)).map(k=>k+' IS NULL');
      if (onlyId) conditions.push('id = ?');
      const fields = ['id','title','directory','time_created','time_updated','time_busy','time_idle'].filter(k=>sc.has(k));
      const query = 'SELECT ' + fields.join(',') + ' FROM ' + sessions + (conditions.length ? ' WHERE ' + conditions.join(' AND ') : '');
      for (const row of db.prepare(query).iterate(...(onlyId ? [onlyId] : []))) {
        const id = String(row.id);
        const key = agent + ':' + id;
        const version = JSON.stringify(['oc4', sessions, row.directory, row.time_updated, row.time_idle, row.time_busy]);
        if (seen.has(id) || isDeletedLibraryConversation(key)) continue;
        const previous = transcript(key);
        if (row.time_updated && previous?.filename === file && previous.version === version &&
            previous.conv_key === (mirrors.get(key) ?? key)) { stats.skipped++; seen.add(id); continue; }
        const s: Snapshot = {id, cwd:directory(row.directory), title: typeof row.title === 'string' ? row.title : undefined,
          created:timestamp(row.time_created), updated:timestamp(row.time_updated), messages:[]};
        for (const item of messagesFor.iterate(id)) {
          const data = parse(item.data);
          const role = modern ? item.type : data?.role;
          if (!visibleOpenCodeTurn(role, data)) continue;
          let text = prose(data.text) || prose(data.content);
          if (!text && partsFor) {
            const rows = scoped ? partsFor.all(item.id,id) : partsFor.all(item.id);
            text = prose(rows.map(part=>parse(part.data)));
          }
          addText(s,role,text,item.time_created ?? data.time?.created);
        }
        if (!s.messages.length) continue;
        seen.add(id);
        if (sc.has('time_busy')) s.pending = Number(row.time_busy) > Number(row.time_idle ?? 0);
        importSnapshot(stats, mirrors, s, {file, version: row.time_updated ? version : version + ':' + s.messages.length + ':' + s.updated,
          modified: s.updated ?? statSync(file).mtimeMs});
      }
    }
    return true;
  }, store);
  if (!complete) stats.error = '本机会话库暂时无法读取';
  return stats;
}

export function importHermes(file: string, mirrors: Map<string,string>, stats: HistoryStats) {
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=200');
    const cols = columns(db,'messages');
    if (!cols.has('session_id') || !cols.has('content') || !cols.has('role')) return;
    const order = cols.has('timestamp') ? 'timestamp,rowid' : 'rowid';
    const messages = db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY ' + order);
    for (const row of db.prepare('SELECT * FROM sessions').iterate()) {
      const id = String(row.id);
      if (row.parent_session_id || row.deleted_at || row.source === 'cron') continue;
      const s: Snapshot = {id, cwd:directory(row.cwd ?? row.working_dir), messages:[], created:timestamp(row.started_at),
        title:typeof row.title === 'string' ? row.title : undefined};
      for (const m of messages.iterate(id)) {
        if (m.error || m.tool_call_id) continue;
        const content = parse(m.content);
        addText(s,m.role,Array.isArray(content) ? content : m.content,m.timestamp);
      }
      const version = JSON.stringify(['hermes', s.updated, s.messages.length, row.ended_at]);
      importSnapshot(stats, mirrors, s, {file,version,modified:statSync(file).mtimeMs});
    }
  } finally { db.close(); }
}
