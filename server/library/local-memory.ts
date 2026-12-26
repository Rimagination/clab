import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeProjectPath } from '../project-key.js';
import { readCoreMemory } from '../memory.js';
import { listMemories } from '../memstore/store.js';
import { getProjectByPath } from '../db.js';
import { dataDirPath } from '../paths.js';
import { listConversations } from './store.js';

export function openChatmemDatabase(): DatabaseSync | null {
  const paths = process.env.CHATMEM_DB_PATH ? [process.env.CHATMEM_DB_PATH] : [
    path.join(dataDirPath, 'imports', 'chatmem-legacy.db'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ChatMem', 'chatmem.db'),
  ];
  for (const filename of paths) {
    if (!filename) continue;
    try { return new DatabaseSync(filename, { readOnly: true }); } catch { /* Try the next location. */ }
  }
  return null;
}

export interface LocalMemoryDocument {
  source: string;
  name: string;
  text: string;
}

const DOCUMENT_PREVIEW_LIMIT = 64 * 1024;

function documentPreview(text: string): string {
  return text.length > DOCUMENT_PREVIEW_LIMIT ? text.slice(0, DOCUMENT_PREVIEW_LIMIT) + '\n…' : text;
}

export function legacyHandoffText(row: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof row.current_goal === 'string' && row.current_goal.trim()) lines.push(row.current_goal.trim());
  const sections = [
    ['done_json', '已完成'], ['next_json', '接下来'], ['key_files_json', '关键文件'], ['commands_json', '历史命令'],
  ];
  for (const [field, title] of sections) {
    const raw = row[field];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let value: unknown = raw;
    try { value = JSON.parse(raw); } catch { /* Keep readable text from older archives. */ }
    const entries = (Array.isArray(value) ? value : value == null ? [] : [value])
      .map(item => typeof item === 'string' ? item.trim() : JSON.stringify(item))
      .filter(Boolean);
    if (entries.length) lines.push(`${title}\n${entries.map(item => '- ' + item).join('\n')}`);
  }
  return lines.join('\n\n');
}

function readArchivedProjectDocuments(cwd: string): LocalMemoryDocument[] {
  const archive = openChatmemDatabase();
  if (!archive) return [];
  try {
    const key = normalizeProjectPath(cwd);
    const repos = archive.prepare('SELECT repo_id, repo_root FROM repos').all();
    const ids = repos.filter(row => typeof row.repo_root === 'string' && normalizeProjectPath(row.repo_root) === key)
      .map(row => row.repo_id);
    if (!ids.length) return [];
    const params = ids.map(() => '?').join(',');
    const tables = new Set(archive.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    const docs: LocalMemoryDocument[] = [];
    if (tables.has('wiki_pages')) {
      for (const row of archive.prepare(`SELECT title, slug, substr(body, 1, ?) AS preview FROM wiki_pages
        WHERE repo_id IN (${params}) AND length(trim(body)) > 0 ORDER BY updated_at DESC`).all(DOCUMENT_PREVIEW_LIMIT + 1, ...ids)) {
        docs.push({ source: '迁入的项目 Wiki', name: String(row.title || row.slug), text: documentPreview(String(row.preview)) });
      }
    }
    if (tables.has('handoff_packets')) {
      for (const row of archive.prepare(`SELECT * FROM handoff_packets
        WHERE repo_id IN (${params}) ORDER BY created_at DESC`).all(...ids)) {
        const text = legacyHandoffText(row);
        if (text) docs.push({ source: '迁入的交接记录', name: String(row.current_goal || row.created_at || '交接'), text: documentPreview(text) });
      }
    }
    if (tables.has('checkpoints')) {
      for (const row of archive.prepare(`SELECT source_agent, created_at, summary, resume_command
        FROM checkpoints WHERE repo_id IN (${params}) ORDER BY created_at DESC`).all(...ids)) {
        const text = [row.summary, row.resume_command ? '当时的续办命令\n' + row.resume_command : null].filter(Boolean).join('\n\n');
        if (text) docs.push({ source: '迁入的检查点', name: [row.source_agent, row.created_at].filter(Boolean).join(' '), text: documentPreview(text) });
      }
    }
    return docs;
  } catch {
    return [];
  } finally {
    archive.close();
  }
}

function readDocument(filename: string, source: string): LocalMemoryDocument[] {
  try {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.size === 0) return [];
    const fd = fs.openSync(filename, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, DOCUMENT_PREVIEW_LIMIT));
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const text = buffer.toString('utf8', 0, length).trim();
      return text ? [{ source, name: path.basename(filename), text: text + (stat.size > length ? '\n…' : '') }] : [];
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function entries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readNotes(dir: string, source: string): LocalMemoryDocument[] {
  return entries(dir)
    .filter(entry => entry.isFile() && /\.md$/i.test(entry.name) && !/^skill\.md$/i.test(entry.name))
    .sort((a, b) => Number(b.name === 'MEMORY.md') - Number(a.name === 'MEMORY.md') || a.name.localeCompare(b.name))
    .slice(0, 30)
    .flatMap(entry => readDocument(path.join(dir, entry.name), source));
}

export function readAgentMemoryDocuments(): LocalMemoryDocument[] {
  const home = os.homedir();
  return [
    ...readNotes(path.join(home, '.qoder', 'memory'), 'Qoder'),
    ...readNotes(path.join(home, '.qoder-cn', 'memory'), 'Qoder'),
    ...readNotes(path.join(home, '.workbuddy', 'memory'), 'WorkBuddy'),
    ...readNotes(path.join(home, '.workbuddy-ai', 'memory'), 'WorkBuddy'),
    ...readNotes(path.join(home, '.codex', 'memories'), 'Codex'),
  ];
}

function readProjectDocuments(cwd: string): LocalMemoryDocument[] {
  const home = os.homedir();
  const key = normalizeProjectPath(cwd).replace(/[^\p{L}\p{N}-]/gu, '-');
  const projectDocs = ['MEMORY.md', 'AGENTS.md', 'CLAUDE.md'].flatMap(name => readDocument(path.join(cwd, name), '项目目录'));
  const clabMemory = readCoreMemory(cwd).trim();
  if (clabMemory) projectDocs.unshift({ source: 'Clab', name: 'MEMORY.md', text: clabMemory });
  for (const [folder, source] of [['.claude', 'Claude Code'], ['.qoder', 'Qoder'], ['.qoder-cn', 'Qoder'], ['.workbuddy', 'WorkBuddy']]) {
    const root = path.join(home, folder, 'projects');
    for (const entry of entries(root)) {
      if (!entry.isDirectory()) continue;
      const name = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
      if (name !== key && (name.slice(0, -9) !== key || !/-[0-9a-f]{8}$/i.test(name))) continue;
      projectDocs.push(...readNotes(path.join(root, entry.name, 'memory'), source));
    }
  }
  return projectDocs;
}

export function readLocalProjectMemory(cwd: string) {
  const scope = { scope: 'project', scopeKey: cwd } as const;
  const memories = listMemories({ ...scope, status: 'active', limit: 100 });
  const pending = listMemories({ ...scope, status: 'candidate', limit: 500 });
  return {
    approved_memories: memories.filter(memory => memory.type !== 'handoff').map(memory => ({ title: memory.subject, text: memory.claim })),
    pending_count: pending.length,
  };
}

export function readLocalProjectReferences(cwd: string) {
  const scope = { scope: 'project', scopeKey: cwd } as const;
  const handoff = listMemories({ ...scope, status: 'active', type: 'handoff', limit: 1 })[0];
  const imported = listMemories({ ...scope, referencesOnly: true, limit: 100 });
  const knownProject = handoff || imported.length || getProjectByPath(cwd) || listConversations({ project: cwd, limit: 1 }).length ||
    listMemories({ ...scope, status: 'active', limit: 1 }).length || listMemories({ ...scope, status: 'candidate', limit: 1 }).length;
  const documents = [...(knownProject ? readProjectDocuments(cwd) : []), ...readArchivedProjectDocuments(cwd)];
  const seen = new Set(documents.map(doc => doc.text));
  for (const memory of imported) {
    const text = documentPreview(memory.claim);
    if (seen.has(text)) continue;
    seen.add(text);
    const source = memory.type === 'handoff' ? '迁入的交接记录' : '迁入的操作记录';
    documents.push({ source, name: memory.subject || source, text });
  }
  return {
    documents,
    recent_handoff: handoff ? { summary: handoff.claim, created_at: new Date(handoff.recorded_at).toISOString() } : null,
  };
}
