import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeletedLibraryConversation, libraryDb, upsertConversation, type LibraryMessage } from './store.js';
import { rememberTranscript, transcript } from './thread-guard.js';

export type HistoryStats = { source: string; imported: number; skipped: number; error?: string };
export type Snapshot = {
  id?: string; cwd?: string; title?: string; created?: number; updated?: number;
  messages: LibraryMessage[]; pending?: boolean;
  listed?: boolean; unverified?: boolean; cleared?: boolean;
};

export function timestamp(value: unknown) {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return;
  return n < 1e11 ? Math.floor(n * 1000) : Math.floor(n);
}

export function directory(value: unknown) {
  if (typeof value !== 'string' || value.includes('\0')) return;
  const local = value.trim().replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '');
  if (!path.isAbsolute(local) || /^[\\/]{2}/.test(local)) return;
  return path.normalize(local);
}

// OpenCode v1 and compatible clients attach a diff summary to ordinary
// user turns. The marker on a compaction message is a different field shape.
export function visibleOpenCodeTurn(role: unknown, data: Record<string, unknown> | null) {
  if (!data || (role !== 'user' && role !== 'assistant') || data.error || data.synthetic ||
      data.hidden || data.internal || data.ignored || ['error','aborted','cancelled'].includes(String(data.finish))) return false;
  const summary = data.summary;
  return !summary || (role === 'user' && typeof summary === 'object' &&
    'diffs' in summary && Array.isArray(summary.diffs));
}

// Only explicitly visible prose can feed search, state extraction or handoff.
export function prose(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    if (value && typeof value === 'object' && 'parts' in value && Array.isArray(value.parts)) return prose(value.parts);
    return '';
  }
  return value.map(p => {
    if (typeof p === 'string') return p;
    if (!p || p.hidden || p.synthetic || p.ignored || p.thought || p.internal || p.toolCallId ||
        p.type && !['text','input_text','output_text'].includes(p.type)) return '';
    return typeof p.text === 'string' ? p.text : '';
  }).filter(Boolean).join('\n');
}

export function addText(s: Snapshot, role: unknown, value: unknown, at?: unknown) {
  if (role !== 'user' && role !== 'assistant') return;
  const content = prose(value).trim();
  if (!content || /^(?:<environment_context>|<system-reminder>|<local-command-caveat>|# AGENTS\.md instructions|<user_instructions>)/.test(content)) return;
  const ts = timestamp(at) ?? null;
  if (ts) {
    s.created ??= ts;
    s.updated = Math.max(ts, s.updated ?? 0);
  }
  s.pending = role === 'user';
  s.messages.push({ role, content: content.slice(0, 50000), ts, seq: s.messages.length, author: null });
}

// Records without a native identity stay readable but can never be sent to
// a provider as a resume token. A mirrored ChatMem row keeps its stable key.
export function importSnapshot(stats: HistoryStats, mirrors: Map<string,string>, snapshot: Snapshot,
    origin: { file: string; version: string; modified: number; reparse?: boolean }) {
  const first = snapshot.messages.find(m => m.role === 'user');
  if (!first && !snapshot.listed && !snapshot.cleared) { stats.skipped++; return; }
  // A local-only key must never pass the native ID validator. Keep two
  // invalid database IDs separate even if both came from the same file.
  const id = snapshot.id && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(snapshot.id)
    ? snapshot.id : '~' + createHash('sha256').update(origin.file).update('\0').update(snapshot.id ?? '').digest('hex');
  const key = stats.source + ':' + id;
  const mirror = snapshot.unverified ? undefined : mirrors.get(key);
  const conv = mirror ?? key;
  const prev = libraryDb().prepare('SELECT updated_at,message_count,title,project_dir FROM conv WHERE conv_key=?').get(conv);
  const updated = snapshot.updated ?? origin.modified;
  const saved = transcript(key);
  // Rewinds and deletions may move the last visible timestamp backwards.
  const revised = !mirror && saved?.filename === origin.file && (origin.reparse || saved.version !== origin.version);
  if ((!first && !snapshot.listed && !revised) || (!first && prev?.message_count && !snapshot.cleared) ||
      (snapshot.unverified && saved?.verified && saved.filename !== origin.file)) {
    stats.skipped++;
    return;
  }
  if (isDeletedLibraryConversation(key) || isDeletedLibraryConversation(conv) ||
      prev && !revised && (Number(prev.updated_at) > updated || (mirror && Number(prev.message_count) > snapshot.messages.length))) {
    stats.skipped++;
    return;
  }
  if (!origin.reparse && prev && saved?.conv_key === conv && saved.version === origin.version && saved.filename === origin.file) { stats.skipped++; return; }
  upsertConversation({
    conv_key: conv, source: mirror ? 'chatmem' : stats.source, agent: stats.source,
    source_id: mirror ? conv.slice('chatmem:'.length) : id,
    title: (mirror && typeof prev?.title === 'string' && prev.title) || snapshot.title?.slice(0, 180) || first?.content.slice(0, 80) || stats.source,
    project_dir: snapshot.cwd ?? (typeof prev?.project_dir === 'string' ? prev.project_dir : null),
    created_at: snapshot.created ?? first?.ts ?? updated, updated_at: updated, message_count: snapshot.messages.length,
  }, snapshot.messages);
  rememberTranscript(key, conv, origin.file, origin.version, snapshot.messages.at(-1)?.role, !!snapshot.pending, !snapshot.unverified);
  stats.imported++;
}
