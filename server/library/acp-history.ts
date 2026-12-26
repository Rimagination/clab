import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import { FORMULA_REVIEW_PROMPT } from '../../shared/formula-review.js';
import { LocalReceipts } from './local-usage.js';
import type { LibraryMessage } from './store.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const dshId = /^(?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const dshFile = 'session.v4.jsonl.zstd';
const limit = 64 * 1024 * 1024;
export type AcpHistoryAgent = 'antigravity' | 'deepseek-harness';
type AgyStore = 'antigravity-cli' | 'antigravity';
type Entry = { store?: AgyStore; unscoped?: boolean; id: string; filename: string; cwd?: string; title?: string };

function localPath(value: unknown) {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'file:' && !url.hostname) return fileURLToPath(url);
  } catch { /* remote and invalid workspace URIs are not local paths */ }
}

function agyEntries(dir: string, onlyId?: string): Entry[] {
  const index = path.join(dir, 'conversation_summaries.db');
  if (!fs.existsSync(index)) return [];
  const db = new DatabaseSync(index, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=250');
    const columns = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(c => c.name));
    const store = path.basename(dir) as AgyStore;
    const where = ['step_count > 0'];
    if (columns.has('app_data_dir')) where.push("app_data_dir=?");
    if (columns.has('non_top_level')) where.push('coalesce(non_top_level,0)=0');
    if (columns.has('parent_conversation_id')) where.push("coalesce(parent_conversation_id,'')=''");
    if (onlyId) where.push('conversation_id=?');
    const rows = db.prepare('SELECT conversation_id, title, workspace_uris FROM conversation_summaries WHERE ' + where.join(' AND '))
      .all(...(columns.has('app_data_dir') ? [store] : []), ...(onlyId ? [onlyId] : []));
    const result: Entry[] = [];
    for (const row of rows) {
      const id = String(row.conversation_id);
      if (!uuid.test(id) || !fs.existsSync(path.join(dir, 'conversations', id + '.db'))) continue;
      const filename = path.join(dir, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (!fs.existsSync(filename)) continue;
      let cwd: string | undefined;
      try { cwd = localPath(JSON.parse(String(row.workspace_uris))?.[0]); } catch { /* no usable directory */ }
      const unscoped = row.workspace_uris === '' || row.workspace_uris === '[]';
      result.push({ id, store, unscoped, filename, cwd, title: typeof row.title === 'string' ? row.title : '' });
    }
    return result;
  } finally { db.close(); }
}

export function* acpEntries(agent: AcpHistoryAgent, home = os.homedir(), onlyId?: string): Generator<Entry> {
  if (onlyId && !(agent === 'antigravity' ? uuid : dshId).test(onlyId)) return;
  if (agent === 'antigravity') {
    // Both indexes can mention a CLI thread. Prefer the owning store and deduplicate by ID.
    const seen = new Set<string>();
    for (const root of ['antigravity-cli', 'antigravity']) {
      for (const entry of agyEntries(path.join(home, '.gemini', root), onlyId)) {
        if (!seen.has(entry.id)) yield entry;
        seen.add(entry.id);
      }
    }
    return;
  }
  const base = path.join(home, '.dsh', 'sessions');
  if (!fs.existsSync(base)) return;
  for (const project of fs.readdirSync(base, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const folder = path.join(base, project.name);
    const ids = onlyId ? [onlyId] : fs.readdirSync(folder, { withFileTypes: true })
      .filter(item => item.isDirectory() && dshId.test(item.name)).map(item => item.name);
    for (const id of ids) {
      const filename = path.join(folder, id, dshFile);
      if (fs.existsSync(filename)) yield { id, filename };
    }
  }
}

// Harness appends one Zstandard frame per batch. Node only decodes the first
// frame. Advance by the decoder's consumed byte count and bound total output.
function decompress(bytes: Buffer, headerOnly = false) {
  const chunks: Buffer[] = [];
  let remaining = limit;
  while (bytes.length) {
    const frame = zstdDecompressSync(bytes, { info: true, maxOutputLength: remaining }) as unknown as
      { buffer: Buffer; engine: { bytesWritten: number } };
    if (!frame.engine.bytesWritten || frame.engine.bytesWritten > bytes.length) throw new Error('Invalid Harness frame');
    chunks.push(frame.buffer);
    if (headerOnly) break;
    remaining -= frame.buffer.length;
    bytes = bytes.subarray(frame.engine.bytesWritten);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function harnessCwd(header: Record<string, unknown>, id: string) {
  if (header.type === 'session' && header.id === id && !header.delegationDepth &&
      typeof header.cwd === 'string' && path.isAbsolute(header.cwd)) return header.cwd;
}

// For an already pinned, projectless link, only recheck the store. agy can
// repopulate workspace_uris from its trajectory after the first prompt.
export function antigravityStore(id: string, cwd: string | undefined, home = os.homedir()): AgyStore | undefined {
  try {
    for (const entry of acpEntries('antigravity', home, id)) {
      if (cwd === undefined || entry.cwd === cwd || (!cwd && entry.store === 'antigravity' && entry.unscoped)) return entry.store;
      break;
    }
  } catch { /* Unknown origin or unreadable index: don't guess a store. */ }
}

export function acpHistoryAvailable(agent: AcpHistoryAgent, id: string, cwd: string, home = os.homedir()) {
  if (agent === 'antigravity') return !!antigravityStore(id, cwd, home);
  if (!cwd) return false;
  try {
    for (const entry of acpEntries(agent, home, id)) {
      const fd = fs.openSync(entry.filename, 'r');
      try {
        const head = Buffer.alloc(65536);
        const bytes = fs.readSync(fd, head, 0, head.length, 0);
        const header = JSON.parse(decompress(head.subarray(0, bytes), true).split('\n', 1)[0]);
        if (harnessCwd(header, id) === cwd) return true;
      } finally { fs.closeSync(fd); }
    }
  } catch { /* unavailable native record: offer a summary */ }
  return false;
}

function visibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n');
}

export async function readAcpHistory(agent: AcpHistoryAgent, entry: Entry) {
  const file = await fs.promises.lstat(entry.filename);
  if (!file.isFile() || file.size > limit) return;
  const raw = await readFile(entry.filename);
  const harness = agent === 'deepseek-harness';
  let { title, cwd } = entry;
  const messages: LibraryMessage[] = [];
  const receipts = new LocalReceipts();
  const seen = new Set<number>();
  let failed = false;
  for (const line of (harness ? decompress(raw) : raw.toString('utf8')).split('\n')) {
    if (!line.trim()) continue;
    const item = JSON.parse(line);
    if (harness && item.type === 'session') {
      cwd = harnessCwd(item, entry.id);
      if (!cwd) return;
      continue;
    }
    if (harness && item.type === 'turn/end' && item.data?.reason?.kind === 'error') failed = true;
    if (harness && item.type === 'session/title' && typeof item.data?.title === 'string') title = item.data.title;
    const user = harness ? item.type === 'user/message' && item.data?.source?.kind === 'user'
      : item.type === 'USER_INPUT' && item.source === 'USER_EXPLICIT';
    const assistant = harness ? item.type === 'assistant/message'
      : item.type === 'PLANNER_RESPONSE' && item.source === 'MODEL';
    if (!user && !assistant) continue;
    const seq = harness ? item.seq : item.step_index;
    if (Number.isSafeInteger(seq) && seen.has(seq)) continue;
    if (assistant) {
      if (Number.isSafeInteger(seq)) seen.add(seq);
      receipts.assistant(agent, harness ? { ...item.data?.message, usage: item.data?.usage } : item);
    }
    let content = visibleText(harness ? (user ? item.data : item.data?.message)?.content : item.content).trim();
    if (user) {
      if (!harness) content = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>(?=\s*(?:<ADDITIONAL_METADATA>|$))/.exec(content)?.[1] ?? content;
      if (content.startsWith(FORMULA_REVIEW_PROMPT + '\n')) content = content.slice(FORMULA_REVIEW_PROMPT.length).trim();
    }
    if (!content || (!user && !messages.length)) continue;
    if (Number.isSafeInteger(seq)) seen.add(seq);
    if (user) receipts.user(messages.length);
    const at = harness ? item.time : Date.parse(item.created_at);
    messages.push({ seq: messages.length, role: user ? 'user' : 'assistant', author: null,
      content: content.slice(0, 50000), ts: Number.isFinite(at) ? at : null });
  }
  // Clab's unattended availability check can also leave a saved session.
  if (messages[0]?.content === 'Reply with only the word PONG.' && !messages.slice(1).some(m => m.role === 'user')) return;
  if (failed && !messages.some(row => row.role === 'assistant')) return;
  if (!messages.length || (harness && !cwd) || cwd?.split(/[\\/]/).includes('acp-probe')) return;
  return { id: entry.id, cwd, messages, receipts, created: messages[0].ts, updated: messages.at(-1)?.ts,
    title: (title?.trim() || messages[0].content).replace(/\s+/g, ' ').slice(0, 150) };
}
