import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as zlib from 'node:zlib';
import { nativeBill, recoverCodexIndex } from './native-usage.js';
import { readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { getMeta, isDeletedLibraryConversation, libraryDb, setMeta, upsertConversation, type LibraryMessage } from './store.js';
import { acpEntries, readAcpHistory, type AcpHistoryAgent } from './acp-history.js';
import { LocalReceipts, receiptsCurrent } from './local-usage.js';
import { openChatmemDatabase } from './chatmem-source.js';
import { rememberTranscript, transcript } from './thread-guard.js';
import { importRegisteredHistories } from './structured-history.js';

export async function agentHistorySources() {
  // Preserve the original marker paths when CODEX_HOME points to ~/.codex
  // through a junction. Changing that path would reimport unchanged chats.
  let codex = path.join(os.homedir(), '.codex');
  if (process.env.CODEX_HOME) {
    const resolved = (p: string) => realpath(p).catch(() => p);
    if (await resolved(process.env.CODEX_HOME) !== await resolved(codex)) codex = process.env.CODEX_HOME;
  }
  const projects = (...bases: (string | undefined)[]) => [...new Set(bases.filter(Boolean)
    .map(base => path.resolve(os.homedir(), base!, 'projects')))];
  return [
    { agent: 'codex', roots: ['sessions', 'archived_sessions'].map(dir => path.join(codex, dir)) },
    { agent: 'claude', roots: projects(process.env.CLAUDE_CONFIG_DIR, '.claude') },
    { agent: 'pi', roots: [path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'), 'sessions')] },
    { agent: 'qoder', roots: projects(process.env.QODER_CONFIG_DIR, '.qoder')
      .filter(root => path.relative(projects('.qoder-cn')[0], root) !== '') },
    { agent: 'qoder-cn', roots: projects('.qoder-cn') },
    { agent: 'workbuddy', roots: projects('.workbuddy', '.workbuddy-ai') },
  ];
}

export function mirroredSessions(): Map<string, string> {
  const imported = new Set(libraryDb().prepare("SELECT conv_key FROM conv WHERE source = 'chatmem' UNION SELECT conv_key FROM deleted_conversation WHERE conv_key LIKE 'chatmem:%'")
    .all().map(row => row.conv_key));
  const keys = new Map<string, string>();
  const db = openChatmemDatabase();
  if (!db) return keys;
  try {
    const rows = db.prepare('SELECT conversation_id, source_agent, source_conversation_id FROM conversations').all() as Array<{
      conversation_id: string; source_agent: string; source_conversation_id: string;
    }>;
    for (const row of rows) {
      const key = `chatmem:${row.conversation_id}`;
      if (row.source_conversation_id && imported.has(key)) keys.set(`${row.source_agent}:${row.source_conversation_id}`, key);
    }
  } catch {
    // An older index may have no source IDs. Direct files can still be read.
  } finally {
    db.close();
  }
  return keys;
}

async function* transcriptFiles(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const filename = path.join(dir, entry.name);
    if (entry.isDirectory() && !['subagents', 'tool-results'].includes(entry.name)) yield* transcriptFiles(filename);
    else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name) && !entry.name.startsWith('agent-')) yield filename;
  }
}

function textPart(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter(part => part && ['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string')
    .map(part => part.text).join('\n').trim();
}

async function readTranscript(filename: string, agent: string, fallbackId: string) {
  let id = agent === 'pi' ? '' : fallbackId;
  let cwd: string | null = null;
  let title = '';
  let created: number | null = null;
  let updated: number | null = null;
  const messages: LibraryMessage[] = [];
  const receipts = new LocalReceipts();
  let qoderRequest: string | undefined;
  const qoder = agent === 'qoder' || agent === 'qoder-cn';
  const compressed = filename.endsWith('.zst');
  const decoder = compressed ? zlib.createZstdDecompress() : null;
  const file = createReadStream(filename);
  const input = decoder ? file.pipe(decoder) : file;
  if (decoder) file.on('error', err => decoder.destroy(err));
  input.once('close', () => file.destroy());
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || row.isSidechain || row.type === 'summary') continue;
    const payload = row.payload;
    if (agent === 'codex') receipts.codex(row);
    if (agent === 'claude' && row.type === 'cost-state' && row.sessionId === id) receipts.claudeStateRow(row);
    if (agent === 'workbuddy' && (row.type === 'function_call' || row.role === 'assistant')) receipts.workbuddy(row);
    if (agent === 'codex' && row.type === 'session_meta') {
      if (payload?.source && typeof payload.source === 'object' && 'subagent' in payload.source) {
        input.destroy();
        return null;
      }
      id = typeof payload?.id === 'string' ? payload.id : id;
      cwd = typeof payload?.cwd === 'string' ? payload.cwd : cwd;
    }
    if (agent === 'pi') {
      if (row.type === 'session' && row.id === fallbackId && typeof row.cwd === 'string') {
        id = row.id;
        cwd = row.cwd;
      }
      if (!id || row.type !== 'message') continue;
    } else if (typeof row.sessionId === 'string') id = row.sessionId;
    if (!cwd && typeof row.cwd === 'string') cwd = row.cwd;
    if (row.type === 'ai-title' && typeof row.aiTitle === 'string') title = row.aiTitle;
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') title = row.customTitle;
    const message = agent === 'codex'
      ? row.type === 'response_item' && payload?.type === 'message' ? payload : null
      : agent === 'pi' ? row.message
      : row.type === 'message' ? row : row.type === 'user' || row.type === 'assistant' ? row.message : null;
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    if (message.role === 'assistant' && agent !== 'codex' && agent !== 'workbuddy') receipts.assistant(agent, message, row.requestId);
    const content = textPart(message.content);
    if (!content || /^(?:<environment_context>|<system-reminder>|<local-command-caveat>|# AGENTS\.md instructions|<user_instructions>)/.test(content)) continue;
    const time = typeof row.timestamp === 'number' ? row.timestamp : Date.parse(row.timestamp);
    const ts = Number.isFinite(time) ? time : null;
    if (ts !== null) {
      created = created === null ? ts : Math.min(created, ts);
      updated = updated === null ? ts : Math.max(updated, ts);
    }
    if (message.role === 'user') {
      const request = qoder ? row.requestSetId : agent === 'workbuddy' ? row.providerData?.conversationRequestId : undefined;
      // Qoder inserts internal prompts in the middle of a request set.
      // Keep the transcript intact, but open only one billing slot per set.
      if (qoder && typeof request === 'string' && request) qoderRequest = request;
      receipts.user(messages.length, ts, qoderRequest || (typeof request === 'string' ? request : undefined));
    }
    messages.push({ seq: messages.length, role: message.role, author: null, content: content.slice(0, 50000), ts });
  }
  const first = messages.find(row => row.role === 'user');
  if (!first) return null;
  return { id, cwd, title: (title.trim() || first.content.replace(/\s+/g, ' ')).slice(0, 150), created, updated, messages, receipts };
}

// Old releases scanned both roots as qoder. Only migrate a directly imported
// record when its exact CN file marker AND its stored transcript agree. Never
// merge by title, ID alone, or a collision with a real international session.
function migrateQoderCN(id: string, marker: string, rows: LibraryMessage[]) {
  const db = libraryDb();
  const old = 'qoder:' + id, key = 'qoder-cn:' + id;
  if (!getMeta(marker) || transcript(old) || isDeletedLibraryConversation(key) ||
      db.prepare('SELECT 1 FROM conv WHERE conv_key=?').get(key)) return;
  const prev = db.prepare('SELECT message_count FROM conv WHERE conv_key=? AND source=?').get(old,'qoder');
  if (!prev || Number(prev.message_count) > rows.length) return;
  const messages = db.prepare('SELECT role,content FROM msg WHERE conv_key=? ORDER BY seq').all(old);
  if (!messages.length || !messages.every((m,i)=>m.role === rows[i]?.role && m.content === rows[i]?.content)) return;
  db.exec('SAVEPOINT region_fix');
  try {
    db.prepare("UPDATE conv SET conv_key=?,source='qoder-cn',agent='qoder-cn' WHERE conv_key=?").run(key,old);
    db.prepare('UPDATE msg SET conv_key=? WHERE conv_key=?').run(key,old);
    db.prepare('UPDATE local_usage SET conv_key=? WHERE conv_key=?').run(key,old);
    db.exec('RELEASE region_fix');
  } catch (error) {
    db.exec('ROLLBACK TO region_fix; RELEASE region_fix');
    throw error;
  }
}

export async function importAgentHistories(usageOnly = false, initialize = false, review = false,
  selected?: { agent: string; filename: string; id?: string }) {
  const mirrored = mirroredSessions();
  const existing = libraryDb().prepare('SELECT updated_at, created_at, title, project_dir, message_count FROM conv WHERE conv_key = ?');
  const totals = [];
  for (const { agent, roots } of await agentHistorySources()) {
    if (selected && agent !== selected.agent) continue;
    let imported = 0;
    let skipped = 0;
    let failures = 0;
    for (const relative of roots) {
      const root = path.resolve(os.homedir(), relative);
      if (selected && !selected.filename.startsWith(root + path.sep)) continue;
      for await (const filename of selected ? [selected.filename] : transcriptFiles(root)) {
        try {
          const compressed = filename.endsWith('.zst');
          const stem = path.basename(filename, compressed ? '.jsonl.zst' : '.jsonl');
          const id = stem.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)?.[0] ?? stem;
          const key = `${agent}:${id}`;
          const expected = mirrored.get(key) ?? key;
          // Background upgrades can only enrich existing conversations.
          // A user-initiated first import can also discover compressed rollouts.
          const known = !!existing.get(expected);
          if (isDeletedLibraryConversation(expected) || isDeletedLibraryConversation(key) ||
            (usageOnly && !known) ||
            (compressed && (agent !== 'codex' || (!initialize && !known && !review) ||
              typeof zlib.createZstdDecompress !== 'function' || await stat(filename.slice(0, -4)).then(() => true, () => false)))) {
            skipped++;
            continue;
          }
          const file = await stat(filename);
          const version = `${file.size}:${file.mtimeMs}`;
          const bill = nativeBill(agent, id, os.homedir(), undefined,
            agent === 'workbuddy' ? path.dirname(relative) : undefined);
          const receiptVersion = agent === 'pi' ? version : `${agent === 'codex' || agent === 'claude' ? 'v3' : 'v2'}:${version}:${bill.version ?? ''}`;
          const marker = `agent-transcript:${createHash('sha1').update(filename).digest('hex')}`;
          const current = known && (compressed || initialize || getMeta(marker) === version);
          // Establish provenance for older indexed files on their next refresh.
          if (current && getMeta(marker) === version && !transcript(key)) {
            const last = libraryDb().prepare('SELECT role FROM msg WHERE conv_key=? ORDER BY seq DESC LIMIT 1').get(expected);
            rememberTranscript(key, expected, filename, version, String(last?.role ?? ''));
          }
          if (agent === 'qoder-cn' && !known && getMeta(marker) && isDeletedLibraryConversation('qoder:' + id)) {
            skipped++;
            continue;
          }
          if ((current || usageOnly) && receiptsCurrent(expected, receiptVersion)) {
            skipped++;
            continue;
          }
          const parsed = await readTranscript(filename, agent, id);
          if (parsed && ((compressed && parsed.id !== id) || (selected?.id && parsed.id !== selected.id))) {
            skipped++;
            continue;
          }
          if (current || usageOnly) {
            if (parsed) {
              const k = agent + ':' + parsed.id;
              parsed.receipts.save(mirrored.get(k) ?? k, parsed.messages, receiptVersion, parsed.id === id ? bill.receipts : undefined);
            }
            skipped++;
            continue;
          }
          if (!parsed) {
            skipped += 1;
            continue;
          }
          const nativeKey = `${agent}:${parsed.id}`;
          const archiveKey = mirrored.get(nativeKey);
          if (agent === 'qoder-cn' && !archiveKey) migrateQoderCN(parsed.id, marker, parsed.messages);
          const convKey = archiveKey ?? nativeKey;
          if (initialize && convKey !== expected && existing.get(convKey)) {
            parsed.receipts.save(convKey, parsed.messages, receiptVersion, parsed.id === id ? bill.receipts : undefined);
            skipped++;
            continue;
          }
          if (isDeletedLibraryConversation(convKey) || isDeletedLibraryConversation(nativeKey)) {
            skipped += 1;
            continue;
          }
          const updated = parsed.updated ?? file.mtimeMs;
          const previous = existing.get(convKey);
          const previousTime = previous?.updated_at;
          const previousCount = Number(previous?.message_count ?? 0);
          if (typeof previousTime === 'number' && (previousTime > updated ||
            !!archiveKey && (previousCount > parsed.messages.length || previousTime === updated && previousCount === parsed.messages.length))) {
            parsed.receipts.save(convKey, parsed.messages, receiptVersion, parsed.id === id ? bill.receipts : undefined);
            setMeta(marker, version);
            skipped += 1;
            continue;
          }
          upsertConversation({
            conv_key: convKey,
            source: archiveKey ? 'chatmem' : agent,
            source_id: archiveKey ? archiveKey.slice('chatmem:'.length) : parsed.id,
            title: archiveKey && typeof previous?.title === 'string' ? previous.title : parsed.title,
            project_dir: parsed.cwd ?? (typeof previous?.project_dir === 'string' ? previous.project_dir : null),
            agent,
            message_count: parsed.messages.length,
            created_at: typeof previous?.created_at === 'number' ? previous.created_at : parsed.created ?? file.birthtimeMs,
            updated_at: updated,
          }, parsed.messages);
          parsed.receipts.save(convKey, parsed.messages, receiptVersion, parsed.id === id ? bill.receipts : undefined);
          rememberTranscript(nativeKey, convKey, filename, version, parsed.messages.at(-1)?.role);
          setMeta(marker, version);
          imported += 1;
        } catch {
          failures += 1;
        }
      }
    }
    totals.push({ source: agent, imported, skipped, error: failures ? `${failures} 份会话日志读取失败` : undefined });
  }
  if (selected) return totals;
  recoverCodexIndex(mirrored);
  totals.push(...await importAcpHistories(os.homedir(), mirrored, usageOnly, initialize));
  if (!usageOnly) totals.push(...await importRegisteredHistories(mirrored));
  return totals;
}

// A targeted refresh never touches other history sources or Clab chats.
export async function importAcpHistories(home = os.homedir(), mirrored = mirroredSessions(), usageOnly = false, initialize = false,
    selected?: {agent: AcpHistoryAgent; id: string}) {
  const previous = libraryDb().prepare('SELECT updated_at, created_at, message_count FROM conv WHERE conv_key=?');
  const results = [];
  for (const agent of ['antigravity','deepseek-harness'] as AcpHistoryAgent[]) {
    if (selected && selected.agent !== agent) continue;
    let imported = 0, skipped = 0, failed = 0;
    try {
      for (const entry of acpEntries(agent, home, selected?.id)) {
        try {
          const key = agent + ':' + entry.id;
          // An existing ChatMem mirror keeps its own source, name and full message history.
          if (mirrored.has(key) || isDeletedLibraryConversation(key)) { skipped++; continue; }
          const file = await stat(entry.filename);
          const marker = 'acp-transcript:' + key;
          const version = JSON.stringify([file.size, file.mtimeMs, entry.title, entry.cwd]);
          const existing = previous.get(key);
          if (usageOnly && !existing) { skipped++; continue; }
          const current = existing && (initialize || getMeta(marker) === version);
          if ((current || usageOnly) && receiptsCurrent(key, version)) { skipped++; continue; }
          const data = await readAcpHistory(agent, entry);
          if (!data) { skipped++; continue; }
          if (current || usageOnly) {
            data.receipts.save(key, data.messages, version);
            skipped++;
            continue;
          }
          const updated = data.updated ?? file.mtimeMs;
          if (existing && (Number(existing.updated_at) > updated || Number(existing.message_count) > data.messages.length)) {
            skipped++;
            continue;
          }
          upsertConversation({ conv_key: key, source: agent, source_id: data.id, agent, title: data.title,
            project_dir: data.cwd || null, message_count: data.messages.length,
            created_at: typeof existing?.created_at === 'number' ? existing.created_at : data.created ?? file.birthtimeMs,
            updated_at: updated }, data.messages);
          data.receipts.save(key, data.messages, version);
          rememberTranscript(key, key, entry.filename, file.size + ':' + file.mtimeMs, data.messages.at(-1)?.role);
          setMeta(marker, version);
          imported++;
        } catch { failed++; }
      }
    } catch { failed++; }
    results.push({ source: agent, imported, skipped, error: failed ? failed + ' 份本机记录暂时无法读取' : undefined });
  }
  return results;
}
