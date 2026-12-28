import { watch, type FSWatcher } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Express } from 'express';
import db from '../db.js';
import { localManagement } from '../local-access.js';
import { agentHistorySources, importAgentHistories, mirroredSessions } from './agent-history.js';
import { getMeta, isDeletedLibraryConversation, libraryDb, setMeta } from './store.js';
import { nativeAgents, type NativeActivity, type NativeAgent, type NativeActivitySnapshot } from '../../shared/native-activity.js';
import { registerNativeFollowup } from './native-followup.js';

type Entry = { item: NativeActivity; filename: string; root: string; inode: number; generation: FSWatcher[]; turn?: string };
const watchers = new Map<NativeAgent, FSWatcher[]>();
const entries = new Map<string, Entry>();
const minute = 60000;
const enabled = (id: NativeAgent) => getMeta('live-activity:' + id) === '1';
const eligible = (agent: NativeAgent, name: string) => agent === 'codex'
  ? /^\d{4}\/\d\d\/\d\d\/rollout-[\w-]+\.jsonl$/i.test(name)
  : /^[^/]+\/[\w-]+\.jsonl$/i.test(name);

function owned(key: string, id: string) {
  return !!db.prepare('SELECT 1 FROM sessions WHERE sdk_session_id=? LIMIT 1').get(id)
    || !!db.prepare('SELECT 1 FROM group_member_sessions WHERE token=? OR fallback_id=? LIMIT 1').get(id, id)
    || !!db.prepare('SELECT 1 FROM local_conversation_links WHERE native_key=? OR conv_key=? LIMIT 1').get(key, key);
}

// Inspect explicit native events only. A quiet file or an orphaned tool call
// cannot tell us whether approval is required, or whether the task succeeded.
export function nativeEvent(agent: NativeAgent, raw: string): NativeActivity['state'] | undefined {
  let row;
  try { row = JSON.parse(raw); } catch { return; }
  if (!row || row.isSidechain) return;
  if (agent === 'codex') {
    const p = row.payload;
    if (row.type === 'event_msg') {
      if (p?.type === 'task_started' || p?.type === 'user_message') return 'running';
      if (p?.type === 'task_complete') return 'finished';
      if (p?.type === 'turn_aborted') return 'stopped';
      if (p?.type === 'error') return 'failed';
      if (p?.type === 'request_user_input' || p?.type === 'permission_request') return 'waiting';
      if (p?.type === 'item_completed') {
        if (p.item?.type === 'AgentMessage' && p.item.phase === 'final_answer') return 'finished';
        if (['UserMessage', 'AgentMessage', 'CommandExecution', 'McpToolCall'].includes(p.item?.type)) return 'running';
      }
    }
    if (row.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(p?.type)) {
      return p.name === 'request_user_input' ? 'waiting' : 'tool';
    }
    if (row.type === 'response_item' && ['function_call_output', 'custom_tool_call_output'].includes(p?.type)) return 'running';
  } else {
    if (row.type === 'user' && !row.isMeta) return 'running';
    if (row.type === 'system' && row.subtype === 'turn_duration') return 'finished';
    if (row.type !== 'assistant') return;
    if (row.isApiErrorMessage) return 'failed';
    if (Array.isArray(row.message?.content)) {
      const call = row.message.content.find((part: { type?: string }) => part?.type === 'tool_use');
      if (call) return call.name === 'AskUserQuestion' || call.name === 'ExitPlanMode' ? 'waiting' : 'tool';
    }
    if (row.message?.stop_reason === 'end_turn') return 'finished';
  }
}

async function inspect(agent: NativeAgent, root: string, relative: string, generation: FSWatcher[]) {
  const filename = path.join(root, relative);
  const id = path.basename(filename, '.jsonl').match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)?.[0];
  if (!id || !eligible(agent, relative) || watchers.get(agent) !== generation) return;
  const canonical = await realpath(filename);
  if (canonical !== path.join(await realpath(root), relative)) return;
  const file = await open(filename, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || Date.now() - info.mtimeMs > 30 * minute) return;
    const buffer = Buffer.alloc(Math.min(info.size, 96 * 1024));
    const offset = info.size - buffer.length;
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    if (offset) lines.shift();
    if (agent === 'codex') {
      const head = Buffer.alloc(Math.min(4096, info.size));
      await file.read(head, 0, head.length, 0);
      const meta = head.toString().split('\n', 1)[0];
      if (!/"type"\s*:\s*"session_meta"/.test(meta) ||
          /"payload"\s*:\s*\{[^{}]*?"id"\s*:\s*"([\da-f-]+)"/i.exec(meta)?.[1] !== id ||
          /"subagent"\s*:/.test(meta)) return;
    }
    const key = agent + ':' + id;
    if (owned(key, id) || isDeletedLibraryConversation(key)) return;
    let state: NativeActivity['state'] | undefined;
    let at = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      state = nativeEvent(agent, line);
      if (!state) continue;
      const event = JSON.parse(line);
      if (agent === 'claude' && event.sessionId !== id) return;
      // Claude also emits turn_duration after an API failure. It is a timing
      // record, never evidence that the failed request subsequently succeeded.
      if (agent === 'claude' && event.type === 'system' && event.subtype === 'turn_duration') {
        for (let j = i - 1; j >= 0; j--) {
          const previous = nativeEvent(agent, lines[j]);
          if (!previous) continue;
          if (previous === 'failed' && JSON.parse(lines[j]).sessionId === id) state = 'failed';
          break;
        }
      }
      at = Date.parse(event.timestamp);
      break;
    }
    if (!state || !Number.isFinite(at) || !at || at > Date.now() + minute || watchers.get(agent) !== generation) return;
    const prior = entries.get(key);
    const previous = prior?.item;
    if (previous && previous.at > at) return;
    const since = previous?.state === state ? previous.since : at;
    // A turn can keep writing tool results while a follow-up is being composed.
    // Carry its marker across tail reads, but never across another task start.
    let turn = prior?.inode === info.ino ? prior.turn : undefined;
    if (agent === 'codex') {
      for (let i = lines.length - 1; i >= 0; i--) {
        // A large initial context may push task_started outside the tail.
        if (!lines[i].includes('"task_started"') && !lines[i].includes('"turn_id"')) continue;
        try {
          const row = JSON.parse(lines[i]);
          if (row.type === 'event_msg' && row.payload?.type === 'task_started') {
            turn = String(row.payload.turn_id ?? row.timestamp);
          } else if ((row.type === 'turn_context' || (row.type === 'event_msg' && row.payload?.type === 'item_completed'))
            && typeof row.payload?.turn_id === 'string') {
            turn = row.payload.turn_id;
          } else continue;
          break;
        } catch { /* First or last line may be incomplete. */ }
      }
    }
    const entry = { item: { id: key, state, agent, at, since }, root, filename, inode: info.ino, generation, turn };
    entries.set(key, entry);
    return entry;
  } finally { await file.close(); }
}

async function start(agent: NativeAgent) {
  if (watchers.has(agent) || !enabled(agent)) return;
  const generation: FSWatcher[] = [];
  // A write queued just before monitoring is turned off must not suppress
  // the initial scan when it is immediately enabled again.
  const pending = new Set<string>();
  watchers.set(agent, generation);
  const source = (await agentHistorySources()).find(s => s.agent === agent)!;
  for (const root of source.roots.filter(dir => path.basename(dir) !== 'archived_sessions')) {
    if (watchers.get(agent) !== generation) return;
    const queue = (file: string) => {
      if (watchers.get(agent) !== generation) return;
      const relative = file.replaceAll('\\', '/');
      if (!eligible(agent, relative)) return;
      const key = path.join(root, relative);
      if (pending.has(key)) return;
      pending.add(key);
      setTimeout(() => {
        pending.delete(key);
        if (watchers.get(agent) !== generation) return;
        void inspect(agent, root, relative, generation).catch(() => {
          for (const [id, entry] of entries) {
            if (entry.generation === generation && entry.filename === key) entries.delete(id);
          }
        });
      }, 400).unref();
    };
    try {
      const watcher = watch(root, { recursive: true, persistent: false }, (_event, file) => { if (file) queue(file); });
      generation.push(watcher);
      watcher.on('error', () => {
        watcher.close();
        const i = generation.indexOf(watcher);
        if (i >= 0) generation.splice(i, 1);
      });
      // Only seed recent files. The watcher also receives writes to older sessions.
      const dirs = agent === 'codex' ? [0, 1].map(days => {
        const date = new Date(Date.now() - days * 86400000);
        return [date.getFullYear(), String(date.getMonth() + 1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('/');
      }) : (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name);
      for (const dir of dirs) {
        if (watchers.get(agent) !== generation) return;
        const files = await readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
        for (const entry of files) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const name = dir + '/' + entry.name;
          const info = await stat(path.join(root, name)).catch(() => null);
          if (info && Date.now() - info.mtimeMs <= 30 * minute) queue(name);
        }
      }
    } catch { /* Not installed or unreadable. Report this source as unavailable. */ }
  }
}

function stop(agent: NativeAgent) {
  watchers.get(agent)?.forEach(w => w.close());
  watchers.delete(agent);
  for (const [key, entry] of entries) if (entry.item.agent === agent) entries.delete(key);
}

export function nativeActivity(): NativeActivity[] {
  const items: NativeActivity[] = [];
  for (const [key, { item }] of entries) {
    const age = Date.now() - item.at;
    const ttl = item.state === 'waiting' ? 30 : item.state === 'running' || item.state === 'tool' ? 5 : 10;
    if (age > ttl * minute || owned(key, key.split(':')[1]) || isDeletedLibraryConversation(key)) entries.delete(key);
    else items.push(item);
  }
  return items.sort((a,b) => Number(b.state === 'waiting') - Number(a.state === 'waiting') || b.at - a.at);
}

// Re-open the exact file before any native write. The watcher's coalescing
// delay must never allow a stale waiting, completion or replacement through.
async function currentEntry(id: string) {
  const entry = entries.get(id);
  if (!entry || !nativeActivity().includes(entry.item)) return;
  const { filename, root, item } = entry;
  const generation = watchers.get(item.agent);
  if (!generation) return;
  const relative = path.relative(root, filename).replaceAll('\\', '/');
  const fresh = await inspect(item.agent, root, relative, generation).catch(() => undefined);
  if (fresh && fresh.inode === entry.inode && nativeActivity().includes(fresh.item)) return fresh;
}

function snapshot(): NativeActivitySnapshot {
  return { items: nativeActivity(), enabled: [...watchers.keys()], unavailable: [...watchers].flatMap(([key, ws]) => ws.length ? [] : [key]) };
}

export function registerNativeActivity(app: Express) {
  for (const id of nativeAgents) if (enabled(id)) void start(id);
  const route = '/api/library/live';
  const revoke = registerNativeFollowup(app, route, currentEntry);
  app.get(route, localManagement, (_req, res) => { res.json(snapshot()); });
  app.put(route, localManagement, async (req, res) => {
    const { agent, enabled: on } = req.body ?? {};
    if (!nativeAgents.includes(agent) || typeof on !== 'boolean') return res.sendStatus(400);
    setMeta('live-activity:' + agent, on ? '1' : '0');
    if (on) await start(agent);
    else { stop(agent); revoke(agent); }
    res.json(snapshot());
  });
  app.post(route + '/open', localManagement, async (req, res) => {
    const key = req.body?.id;
    const entry = entries.get(key);
    if (!entry || !nativeActivity().some(item => item.id === key)) return res.sendStatus(404);
    const { filename, root, item } = entry;
    const relative = path.relative(root, filename).replaceAll('\\', '/');
    if (!eligible(item.agent, relative) || await realpath(filename).catch(() => '') !== path.join(await realpath(root), relative)
        || !enabled(item.agent)) return res.sendStatus(404);
    await importAgentHistories(false, false, false, { agent: item.agent, filename });
    const target = mirroredSessions().get(key) ?? key;
    if (!libraryDb().prepare('SELECT 1 FROM conv WHERE conv_key=?').get(target)) return res.sendStatus(404);
    res.json({ key: target });
  });
}
