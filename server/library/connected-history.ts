import { lstat, realpath } from 'node:fs/promises';
import { allAgentDefs, findDef, RETIRED_AGENT_IDS } from '../agents/definitions.js';
import { listProjects } from '../db.js';
import { isBuiltinAgentHidden, loadHiddenAgentIds } from '../agents/hiddenAgents.js';
import type { NativeHistoryEntry } from '../agents/types.js';
import { importOpenCode, museEntries } from './database-history.js';
import { registry } from '../agents/registry.js';
import { validArchiveId } from '../agents/session-capabilities.js';
import { directScope } from '../direct-member-sessions.js';
import { importAcpHistories, importAgentHistories, mirroredSessions } from './agent-history.js';
import { importRegisteredHistories } from './structured-history.js';
import { addText, directory, type Snapshot, type HistoryStats } from './session-history.js';
import { getConversationMeta, isDeletedLibraryConversation, libraryDb, upsertConversation } from './store.js';
import { claimThread, fileVersion, nativeThreadBusy, transcript } from './thread-guard.js';

function scope(agent: string, cwd: string) {
  return directScope({ system_prompt: null, scenario_id: null }, agent,
    findDef(agent)?.descriptor.kind, cwd || process.cwd(), 'default')?.();
}

export function listedHistory(key: string, agent: string, cwd: string) {
  const row = libraryDb().prepare('SELECT scope,replay,origin FROM acp_history_pending WHERE conv_key=?').get(key);
  if (row && !transcript(key)) return { matches: row.scope === scope(agent, cwd), replay: !!row.replay, origin: row.origin };
}

// A filter can prioritize an existing workspace, never add arbitrary paths
// supplied by the browser. Do not forward another agent's transcript roots.
async function historyProjects(agent: string, projects: string[], preferred?: string) {
  const known = libraryDb().prepare(`SELECT project_dir FROM conv WHERE agent=? AND project_dir IS NOT NULL
    GROUP BY project_dir ORDER BY MAX(updated_at) DESC`).all(agent);
  const candidates = new Set([...projects, ...known.map(r => String(r.project_dir))]);
  const ordered = preferred && candidates.has(preferred) ? [preferred, ...candidates] : [...candidates];
  const result = new Map<string, string>();
  for (const value of ordered) {
    const cwd = directory(value);
    if (!cwd || result.has(cwd)) continue;
    const real = await realpath(cwd).catch(() => undefined);
    if (!real || !directory(real) || result.has(real) || !(await lstat(real).catch(() => undefined))?.isDirectory()) continue;
    result.set(real, cwd);
  }
  return [...result.values()];
}

function saveListing(agent: string, entry: NativeHistoryEntry, mirrors: Map<string,string>,
    origin: 'muse' | 'provider') {
  const key = agent + ':' + entry.id;
  const cwd = findDef(agent)?.localHistory?.targeted ? '' : directory(entry.cwd);
  if (cwd === undefined || !validArchiveId(agent,entry.id) || mirrors.has(key) || isDeletedLibraryConversation(key) ||
      transcript(key) || nativeThreadBusy(agent,entry.id)) return false;
  const previous = getConversationMeta(key);
  const listing = listedHistory(key, agent, cwd);
  const replay = entry.replay !== false && !!registry.getProvider(agent)?.historyReplay;
  if (previous && ((previous.project_dir || '') !== cwd || listing?.matches === false ||
      (listing && !replay && !entry.updated && previous.title === entry.title) ||
      (listing && entry.updated && (previous.updated_at ?? 0) >= entry.updated &&
        (previous.message_count || !replay || listing.replay) &&
        !(origin === 'provider' && listing.origin === 'muse' && !previous.message_count)))) return false;
  const stamp = scope(agent,cwd);
  if (!stamp) return false;
  if (!previous?.message_count) {
    upsertConversation({conv_key:key,source:agent,source_id:entry.id,agent,title:entry.title.slice(0,180),
      project_dir:cwd || null,created_at:previous?.created_at ?? entry.created ?? (entry.updated || null),
      updated_at:entry.updated || previous?.updated_at || null,message_count:0},[]);
  }
  libraryDb().prepare('INSERT OR REPLACE INTO acp_history_pending(conv_key,scope,updated,replay,origin) VALUES(?,?,?,?,?)')
    .run(key,stamp,entry.updated,Number(replay),origin);
  return true;
}

// The same read-only native stores can be refreshed during a local upgrade
// without launching providers, running a model or modifying any vendor DB.
export function indexNativeStores(includeOpenCode = true, mirrors = mirroredSessions()) {
  const results: HistoryStats[] = [];
  const hidden = new Set([...RETIRED_AGENT_IDS, ...loadHiddenAgentIds()]);
  for (const {descriptor,localHistory} of allAgentDefs()) {
    const agent = descriptor.id;
    if (hidden.has(agent)) continue;
    if (includeOpenCode && localHistory?.openCodeStore) {
      results.push(importOpenCode(mirrors, agent, localHistory.openCodeStore));
    }
    if (localHistory?.format !== 'muse') continue;
    const stats: HistoryStats = {source:agent, imported:0, skipped:0};
    try {
      for (const entry of museEntries()) {
        if (saveListing(agent, entry, mirrors, 'muse')) stats.imported++;
        else stats.skipped++;
      }
    } catch { stats.error = '本机会话索引暂时无法读取'; }
    if (stats.imported || stats.skipped || stats.error) results.push(stats);
  }
  return results;
}

// Run only on explicit library sync. The regular importer already handled
// compatible OpenCode stores, so only collect additional indexes here.
export async function indexConnectedHistories(preferred?: string) {
  const mirrors = mirroredSessions();
  const results = indexNativeStores(false, mirrors);
  const projects = listProjects().map(row => row.path);
  const hidden = new Set([...RETIRED_AGENT_IDS, ...loadHiddenAgentIds()]);
  for (const {descriptor} of allAgentDefs()) {
    const agent = descriptor.id;
    if (hidden.has(agent) || agent === 'antigravity') continue;
    const provider = registry.getProvider(agent);
    if (!provider?.historyIndex || !registry.get(agent)?.status.installed) continue;
    const stats: HistoryStats = {source:agent, imported:0, skipped:0};
    try {
      const roots = descriptor.kind === 'acp' ? await historyProjects(agent, projects, preferred) : [];
      for await (const entry of provider.historyIndex(roots)) {
        if (saveListing(agent,entry,mirrors,'provider')) stats.imported++;
        else stats.skipped++;
      }
    } catch { stats.error = '部分项目的历史暂时无法读取'; }
    if (stats.imported || stats.skipped || stats.error) results.push(stats);
  }
  return results;
}

// Only refresh the indexed file that owns this row. No rescans, no CLI
// startup, and no traversal of filenames supplied by the composer.
async function refreshFile(key: string, nativeKey: string) {
  const source = transcript(nativeKey);
  if (!source || !/\.(?:jsonl?|ndjson|txt)(?:\.zst|\.zstd)?$/i.test(source.filename)) return;
  const {filename} = source;
  const file = await lstat(filename).catch(() => undefined);
  if (!file?.isFile() || fileVersion(file) === source.version) return;
  const sep = nativeKey.indexOf(':');
  const agent = nativeKey.slice(0, sep), id = nativeKey.slice(sep + 1);
  const spec = findDef(agent)?.localHistory;
  if (!validArchiveId(agent,id) || nativeThreadBusy(agent,id) || (await realpath(filename).catch(() => undefined)) !== filename) return;
  const mirrors = new Map<string,string>();
  if (key !== nativeKey) mirrors.set(nativeKey,key);
  if (agent === 'deepseek-harness' || agent === 'antigravity') {
    await importAcpHistories(undefined, mirrors, false, false, {agent,id});
  } else if (spec?.format === 'dedicated') {
    await importAgentHistories(false, false, false, {agent,id,filename});
  } else {
    await importRegisteredHistories(mirrors, {agent,id,filename});
  }
}

const pending = new Map<string, Promise<void>>();
export async function loadSelectedHistory(key: string) {
  const loading = pending.get(key);
  if (loading) return loading;
  const task = readSelected(key);
  pending.set(key, task);
  try { await task; } finally { pending.delete(key); }
}

async function readSelected(key: string) {
  const db = libraryDb();
  const file = db.prepare('SELECT native_key,filename FROM native_transcript WHERE conv_key=?').get(key);
  if (file) {
    const nativeKey = String(file.native_key);
    const [agent,id] = nativeKey.split(':');
    const store = findDef(agent)?.localHistory?.openCodeStore;
    if (store && String(file.filename).endsWith('.db') && validArchiveId(agent,id) && !nativeThreadBusy(agent,id)) {
      const mirror = new Map<string,string>();
      if (key !== nativeKey) mirror.set(nativeKey,key);
      importOpenCode(mirror, agent, store, id);
      return;
    }
    return refreshFile(key, nativeKey);
  }
  const info = db.prepare('SELECT scope,updated FROM acp_history_pending WHERE conv_key=? AND replay=1').get(key);
  if (!info || transcript(key)) return;
  const row = getConversationMeta(key);
  if (!row) return;
  const {source:agent, source_id:id, project_dir:cwd} = row;
  const provider = registry.getProvider(agent);
  // Missing or disconnected runtimes must not block the saved preview or
  // launch an unrelated process. Keep replay pending for reconnection.
  if (!provider?.historyReplay || !cwd || scope(agent,cwd) !== info.scope || !validArchiveId(agent,id) ||
      isBuiltinAgentHidden(agent) || registry.get(agent)?.status.availability !== 'ready' ||
      provider.canResumeLocal?.() === false || nativeThreadBusy(agent,id)) return;
  const release = claimThread(key);
  if (!release) throw new Error('原会话正在使用，请稍后重试。');
  try {
    const rows = await provider.historyReplay(id,cwd);
    const s: Snapshot = {messages:[]};
    for (const item of rows) addText(s,item.role,item.text);
    if (scope(agent,cwd) !== info.scope || isDeletedLibraryConversation(key) || transcript(key) ||
        !db.prepare('SELECT 1 FROM acp_history_pending WHERE conv_key=? AND scope=? AND updated=?').get(key,info.scope,info.updated)) return;
    if (s.messages.some(m => m.role === 'user')) {
      upsertConversation({...row, updated_at:Number(info.updated) || row.updated_at},s.messages);
    }
    db.prepare('UPDATE acp_history_pending SET replay=0 WHERE conv_key=?').run(key);
  } finally { release(); }
}
