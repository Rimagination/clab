import { lstat, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { addText, directory, importSnapshot, prose, timestamp, visibleOpenCodeTurn, type HistoryStats, type Snapshot } from './session-history.js';
import { fileVersion, transcript } from './thread-guard.js';
import { isDeletedLibraryConversation } from './store.js';

async function children(dir: string) {
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return [];
  return readdir(dir, {withFileTypes: true}).catch(() => []);
}

async function readJson(file: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return;
  return JSON.parse(await readFile(file, 'utf8'));
}

// Legacy OpenCode-compatible storage uses three directories. Never follow
// paths from the JSON. Only exact parent/child IDs can join across directories.
async function records(root: string, id: string) {
  if (!/^[a-z0-9_-]{1,128}$/i.test(id)) return [];
  const dir = path.join(root, id);
  const rows = [];
  for (const file of await children(dir)) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    const item = await readJson(path.join(dir, file.name));
    if (typeof item?.id === 'string' && file.name === item.id + '.json') rows.push(item);
  }
  return rows.sort((a, b) => (Number(a.time?.created) - Number(b.time?.created)) || a.id.localeCompare(b.id));
}

export async function importOpenCodeFiles(mirrors: Map<string, string>, agent: string, store: string, stats: HistoryStats) {
  if (!/^[a-z0-9_-]+$/i.test(store)) return;
  const base = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share');
  const root = path.join(base, store, 'storage');
  const sessions = path.join(root, 'session');
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return;
  const messages = path.join(root, 'message'), parts = path.join(root, 'part');
  if (!(await lstat(messages).catch(() => undefined))?.isDirectory() ||
      !(await lstat(parts).catch(() => undefined))?.isDirectory()) return;
  for (const project of await children(sessions)) {
    if (!project.isDirectory()) continue;
    const folder = path.join(sessions, project.name);
    for (const entry of await children(folder)) {
      if (!entry.isFile() || !/^[a-z0-9_-]{1,128}\.json$/i.test(entry.name)) continue;
      const file = path.join(folder, entry.name);
      const id = path.parse(entry.name).name;
      const key = agent + ':' + id;
      try {
        const saved = transcript(key);
        if (isDeletedLibraryConversation(key) || saved?.filename.endsWith('.db')) continue;
        const info = await lstat(file);
        const version = fileVersion(info);
        if (saved?.filename === file && saved.version === version) { stats.skipped++; continue; }
        const header = await readJson(file);
        const cwd = directory(header?.directory);
        if (!cwd || header?.id !== id || header.parentID || header.time?.archived || header.time?.deleted) continue;
        const s: Snapshot = { id, cwd, messages: [], title: typeof header.title === 'string' ? header.title : undefined,
          created: timestamp(header.time?.created), updated: timestamp(header.time?.updated) };
        for (const row of await records(messages, id)) {
          if (row.sessionID !== id || !visibleOpenCodeTurn(row.role, row)) continue;
          const chunks = (await records(parts, row.id)).filter(p =>
            p.sessionID === id && p.messageID === row.id && p.type === 'text');
          addText(s, row.role, prose(chunks), row.time?.created);
          if (row.finish === 'tool-calls') s.pending = true;
        }
        if (fileVersion(await lstat(file)) === version) importSnapshot(stats, mirrors, s, {file, version, modified: info.mtimeMs});
      } catch { stats.error = '部分本机会话文件暂时无法读取'; }
    }
  }
}
