import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { conversationAgent } from '../../shared/conversation-agent.js';
import { dataDirPath } from '../paths.js';
import { openChatmemDatabase } from './chatmem-source.js';
import type { LocalUsage } from './local-usage.js';
import { usageFileRecords } from './usage-files.js';

interface ImportedTurn extends LocalUsage {
  id: string;
  agent: string;
  session: string;
  at: number | null;
}
interface History {
  // Only unlinked histories contribute sessions and user messages. When a
  // conversation was continued, its questions already exist in chat.db.
  sessions: Set<string>;
  users: Array<{ session: string; at: number | null }>;
  turns: ImportedTurn[];
  receipts: ReturnType<typeof usageFileRecords>;
}
const empty = (): History => ({ sessions: new Set(), users: [], turns: [], receipts: [] });
const library = path.join(dataDirPath, 'library.db');
const exists = (db: DatabaseSync, table: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);

function nativeKeys() {
  const archive = openChatmemDatabase();
  const keys = new Map<string, string>();
  if (archive) {
    try {
      const rows = archive.prepare('SELECT conversation_id, source_agent, source_conversation_id FROM conversations');
      for (const r of rows.iterate()) {
        if (r.source_agent && r.source_conversation_id) keys.set(String(r.conversation_id), r.source_agent + ':' + r.source_conversation_id);
      }
    } catch { /* Older ChatMem archives have no native IDs. */ }
    finally { archive.close(); }
  }
  return keys;
}

type Link = { session: string; through: number | null };
function links(chat: DatabaseSync) {
  const map = new Map<string, Link>();
  if (exists(chat, 'sessions')) {
    const fields = new Set(chat.prepare('PRAGMA table_info(sessions)').all().map(c => c.name));
    if (fields.has('sdk_session_id') && fields.has('agent_id')) {
      for (const r of chat.prepare("SELECT id,agent_id,sdk_session_id FROM sessions WHERE kind='direct' AND sdk_session_id IS NOT NULL").iterate()) {
        map.set(r.agent_id + ':' + r.sdk_session_id, { session: String(r.id), through: null });
      }
    }
  }
  if (exists(chat, 'local_conversation_links')) {
    for (const r of chat.prepare('SELECT * FROM local_conversation_links').iterate()) {
      const link = { session: String(r.session_id), through: typeof r.imported_through === 'number' ? r.imported_through : null };
      map.set(String(r.conv_key), link);
      if (r.native_key) map.set(String(r.native_key), link);
    }
  }
  return map;
}

function read(db: DatabaseSync, linked: Map<string, Link>) {
  const history = empty();
  const mirrors = nativeKeys();
  const seen = new Set<string>();
  const usage = exists(db, 'local_usage');
  const query = db.prepare(`SELECT c.conv_key,c.source,c.source_id,c.agent,${usage ? 'u.receipts' : 'NULL'} AS receipts
    FROM conv c ${usage ? 'LEFT JOIN local_usage u ON c.conv_key=u.conv_key' : ''}
    WHERE c.source <> 'own' ${exists(db, 'deleted_conversation') ? 'AND NOT EXISTS (SELECT 1 FROM deleted_conversation d WHERE d.conv_key=c.conv_key)' : ''}
    ORDER BY c.source='chatmem', c.message_count DESC, c.conv_key`);
  const messages = db.prepare("SELECT seq,role,ts FROM msg WHERE conv_key=? AND role IN ('user','assistant') AND content<>'' ORDER BY seq");
  for (const row of query.iterate()) {
    const key = String(row.conv_key);
    const native = row.source === 'chatmem' ? mirrors.get(String(row.source_id)) ?? key : row.source + ':' + row.source_id;
    if (seen.has(native)) continue;
    seen.add(native);
    const link = linked.get(key) ?? linked.get(native);
    // A plain native ID match is a mirror of a thread created by Clab.
    if (link && link.through == null) continue;
    const session = link?.session ?? key;
    const agent = conversationAgent(String(row.agent ?? ''), String(row.source));
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 24);
    let receipts: Record<string, LocalUsage> = {};
    if (typeof row.receipts === 'string') {
      try { receipts = JSON.parse(row.receipts) ?? {}; } catch { /* counts remain available */ }
    }
    let question: number | undefined;
    let reply: ImportedTurn | undefined;
    for (const m of messages.iterate(key)) {
      const seq = Number(m.seq);
      if (link && seq > link.through!) break;
      const at = typeof m.ts === 'number' && m.ts > 0 ? m.ts : null;
      if (m.role === 'user') {
        if (!link) {
          history.sessions.add(key);
          history.users.push({ session, at });
        }
        question = seq;
        reply = undefined;
      } else if (question !== undefined) {
        // Agents often split reasoning, tools and the final answer across
        // multiple assistant messages. Count one reply at its last timestamp.
        if (reply) { if (at != null) reply.at = at; }
        else {
          reply = { ...receipts[question], id: 'local-' + hash + '-' + question, session, agent, at };
          history.turns.push(reply);
        }
      }
    }
  }
  history.receipts = usageFileRecords(db, [...linked.keys(), ...seen]);
  return history;
}

// The performance panel polls every three seconds. Invalidate on sync,
// deletion, WAL checkpoint or a newly linked session, without retaining text.
let cache: { version: string; history: History } | undefined;
export function localHistory(chat: DatabaseSync): History {
  if (!fs.existsSync(library)) return empty();
  let db: DatabaseSync | undefined;
  try {
    const linked = links(chat);
    const files = [library, library + '-wal', process.env.CHATMEM_DB_PATH ?? path.join(dataDirPath, 'imports', 'chatmem-legacy.db')];
    const version = JSON.stringify([[...linked], files.map(file => {
      const s = fs.statSync(file, { throwIfNoEntry: false });
      return s && [s.ino, s.size, s.mtimeMs];
    })]);
    if (cache?.version === version) return cache.history;
    db = new DatabaseSync(library, { readOnly: true });
    const history = read(db, linked);
    cache = { version, history };
    return history;
  } catch { return empty(); } finally { db?.close(); }
}

export function repetitionCounts(chat: DatabaseSync, history: History) {
  const seen = new Map<string, { session: string; count: number; repeated: boolean }>();
  function collect(db: DatabaseSync, local: boolean) {
    const sql = `SELECT lower(replace(replace(substr(content,1,200),' ',''),char(10),'')) AS k,
      ${local ? 'conv_key' : 'session_id'} AS sid FROM ${local ? 'msg' : 'messages'}
      WHERE role='user' AND length(content)>=8`;
    for (const r of db.prepare(sql).iterate()) {
      const session = String(r.sid);
      if (local && !history.sessions.has(session)) continue;
      const key = String(r.k);
      const sample = seen.get(key) ?? { session, count: 0, repeated: false };
      sample.count++;
      sample.repeated ||= sample.session !== session;
      seen.set(key, sample);
    }
  }
  collect(chat, false);
  if (history.sessions.size) {
    const db = new DatabaseSync(library, { readOnly: true });
    try { collect(db, true); } finally { db.close(); }
  }
  let userMessages = 0, repeatedAcrossSessions = 0;
  for (const row of seen.values()) {
    userMessages += row.count;
    if (row.repeated) repeatedAcrossSessions += row.count;
  }
  return { userMessages, repeatedAcrossSessions, rate: userMessages ? repeatedAcrossSessions / userMessages : 0 };
}
